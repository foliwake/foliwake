// Rules of the open-source hygiene scan (tools/oss/scan.mjs). Each rule finds matches in one file's text;
// a problem is { path, line, rule, found }. Test fixtures may hold fake credentials only in an obviously fake
// form (see FAKE_SECRET).

/** Credentials: PEM private keys and token formats of npm, GitHub, GitLab, AWS, Google, Stripe, Slack, Resend. */
const SECRETS = [
  { rule: 'a PEM private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { rule: 'an npm token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { rule: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{40,})\b/g },
  { rule: 'a GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { rule: 'an AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { rule: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { rule: 'a Stripe or OpenAI key', pattern: /\bsk[-_](?:live_)?[A-Za-z0-9]{24,}\b/g },
  { rule: 'a Slack token', pattern: /\bxox[bpa]-[A-Za-z0-9-]{10,}\b/g },
  { rule: 'a Resend key', pattern: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}\b/g },
];

/**
 * Fake credentials that tests use on purpose: an AWS documentation-style key, all-caps or digit-run tokens,
 * and PEM blocks whose body is a placeholder variable. A match that also matches this is not reported.
 */
const FAKE_SECRET = /^(AKIA(?:ABCDEFGHIJKLMNOP|IOSFODNN7EXAMPLE)|glpat-[A-Z0-9-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)$/;

/** References to the private history: plans, phases, reviews, pull requests, agents and dated owner decisions. */
const HISTORY = [
  { rule: 'a private planning document', pattern: /\bdocs\/(?:plan|phases|reviews|tasks|research|briefs?)\//gi },
  { rule: 'a dated owner decision', pattern: /\bowner(?: [a-z]+)?,? 20\d\d-\d\d/gi },
  { rule: 'a review id', pattern: /\b(?:RR|P\d+-R)-?\d{2}\b/g },
  { rule: 'an agent name', pattern: /\b(?:Codex|Fable|Claude Code)\b/g },
  { rule: 'a pull request number', pattern: /\b(?:PR|pull request|review of|issue)\s*#\d+/gi },
  { rule: 'a pull request of another repository', pattern: /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+ #\d+\b/g },
  { rule: 'a plan or phase number', pattern: /\b(?:plan|brief|phase) \d+[a-z]?\b/gi },
  { rule: 'an owner decision', pattern: /\bowner(?:'s)? decision\b/gi },
  { rule: 'a spec or requirement id', pattern: /\b(?:SPEC-[A-Z] ?\d+|FR\d+|P\d+S\d+|P\d+-[A-Z]?\d+)\b/g },
  { rule: 'a fix round or snapshot id', pattern: /\b(?:fix round \d+|P\d+S-?\d+|T-\d+)\b/gi },
  { rule: 'an acceptance-record note', pattern: /\b(?:owner acceptance|merged in #\d+|without code review)\b/gi },
  { rule: 'a slice or audit id', pattern: /\b(?:slice \d+|audit [A-Z]\d+)\b/gi },
  { rule: 'a dated review', pattern: /\b(?:UX|design|security|code) review,? 20\d\d-\d\d/gi },
];

/** Paths of a developer machine or a build host. */
/** Also a home-relative work folder (`~/sandbox/…`), the form agents' notes use. */
const LOCAL_PATH = {
  rule: 'a local path',
  pattern: /\/Users\/[\w.-]+\/|\/home\/[\w.-]+\/|\/private\/(?:var|tmp)\/|~\/sandbox\//g,
};


/**
 * Foliwake hosts. foliwake.dev is the development installation: none of its hosts may appear. foliwake.org is the
 * public product domain: its apex and the product hosts below may appear.
 */
const FOLIWAKE_HOST = /\b(?:[a-z0-9-]+\.)*foliwake\.(?:dev|org)\b/gi;
const PUBLIC_HOSTS = new Set(
  ['', 'www.', 'docs.', 'sdk.', 'showroom.', 'demo.', 'sidekick.', 'cloud.'].map((sub) => `${sub}foliwake.org`),
);

/**
 * IPv4 literals. Private, loopback, link-local, documentation and well-known service addresses (cloud metadata,
 * public DNS) are fine: tests of address filtering need them. Any other public address may be a real server.
 */
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
// 192.31.196/24, 192.52.193/24, 192.88.99/24, 192.175.48/24: IANA special-purpose blocks (SSRF block lists).
const HARMLESS_IPV4 =
  /^(?:192\.(?:31\.196|52\.193|88\.99|175\.48)\.|0\.|10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.0\.[02]\.|198\.(?:1[89]|51\.100)\.|203\.0\.113\.|22[4-9]\.|2[3-5]\d\.|8\.8\.[48]\.|1\.1\.1\.1$|168\.63\.129\.16$)/;

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function matchesOf(text, pattern) {
  return [...text.matchAll(pattern)].map((m) => ({ found: m[0], index: m.index }));
}

function secretProblems(text) {
  return SECRETS.flatMap(({ rule, pattern }) =>
    matchesOf(text, pattern)
      .filter((m) => !FAKE_SECRET.test(m.found))
      .map((m) => ({ ...m, rule })),
  );
}

function patternProblems(text, rules) {
  return rules.flatMap(({ rule, pattern }) => matchesOf(text, pattern).map((m) => ({ ...m, rule })));
}

function hostProblems(text) {
  const hosts = matchesOf(text, FOLIWAKE_HOST).filter((m) => !PUBLIC_HOSTS.has(m.found.toLowerCase()));
  const addresses = matchesOf(text, IPV4).filter((m) => !HARMLESS_IPV4.test(m.found));
  return [...hosts, ...addresses].map((m) => ({ ...m, rule: 'an internal host or address' }));
}

function nameProblems(text, names) {
  const lowered = text.toLowerCase();
  return names.flatMap((name) => {
    const index = lowered.indexOf(name);
    return index < 0 ? [] : [{ found: '(a private name)', index, rule: 'a private name' }];
  });
}

/** A line that holds this marker is not checked: a deliberate fake, a boundary value or a privacy guard's input. */
const ALLOW_MARKER = 'oss-scan: allow';

function allowedLines(text) {
  const allowed = new Set();
  text.split('\n').forEach((line, i) => {
    if (line.includes(ALLOW_MARKER)) allowed.add(i + 1);
  });
  return allowed;
}

/** Every problem of one file `{ path, text }`; `names` are lower-case private names. */
export function problemsOf({ path, text }, names) {
  const found = [
    ...secretProblems(text),
    ...patternProblems(text, [...HISTORY, LOCAL_PATH]),
    ...hostProblems(text),
    ...nameProblems(text, names),
  ];
  const inPath = names.some((name) => path.toLowerCase().includes(name));
  const pathProblem = inPath ? [{ path, line: 0, rule: 'a private name in the path', found: path }] : [];
  const allowed = allowedLines(text);
  const problems = found
    .map((m) => ({ path, line: lineOf(text, m.index), rule: m.rule, found: m.found }))
    .filter((p) => !allowed.has(p.line));
  return [...pathProblem, ...problems];
}

/**
 * listing-copy.mjs — read an App Store listing document and hold a store file to
 * it, so the copy in the two cannot drift.
 *
 * A store file is what `asc-create-release.mjs` writes to App Store Connect; the
 * listing document is where a person reads and approves the same words, and it
 * lives in the app's own repository (`zapit`'s mobile/APP-STORE-LISTING.md,
 * `coursemate-ios`'s docs/APP-STORE-LISTING.md). Nothing generates one from the
 * other across repositories, so the comparison is made here and run as a test:
 * parse the document's table and its fenced copy, compare field by field.
 *
 *   parseListing(markdown)                -> { rows, copy }
 *   compareListing(store, parsed, label)  -> problems (empty when they agree)
 *   fetchListing({ repo, path })          -> the document's text, from raw.githubusercontent
 *
 * Only fields the document carries are compared, except the four pieces of copy
 * a listing has to carry for a release: a missing promotional text or description
 * is a failure, not a skip.
 */

const TABLE_FIELDS = {
  name: /^name$/i,
  subtitle: /^subtitle$/i,
  keywords: /^keywords$/i,
  supportUrl: /^support url$/i,
  marketingUrl: /^marketing url$/i,
  privacyPolicyUrl: /^privacy policy url$/i,
  version: /^version$/i,
  bundleId: /^bundle id$/i,
};

/** Table rows whose absence is drift rather than a document that leaves them out
 *  on purpose: these two are on every App Store listing page. */
const REQUIRED_ROWS = ['subtitle', 'keywords'];

/** The fenced copy a listing has to hold, and how each heading names it. */
const COPY_FIELDS = [
  { key: 'promotionalText', heading: /^promotional text\b/i, name: 'Promotional text' },
  { key: 'description', heading: /^description\b/i, name: 'Description' },
];

/** The text inside the first fenced block after the first heading that matches,
 *  or undefined when the document has no such heading or no fence under it. */
function fencedAfter(body, test) {
  const lines = body.split('\n');
  const at = lines.findIndex((line) => {
    const heading = line.match(/^#{2,4}\s+(.*)$/);
    return heading && test(heading[1].trim());
  });
  if (at < 0) return undefined;
  let open = -1;
  for (let i = at + 1; i < lines.length; i += 1) {
    if (/^#{1,2}\s+/.test(lines[i])) return undefined; // the next section, no fence
    if (lines[i].trim().startsWith('```')) {
      open = i;
      break;
    }
  }
  if (open < 0) return undefined;
  for (let i = open + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '```') return lines.slice(open + 1, i).join('\n');
  }
  return undefined;
}

/**
 * A listing document as data: `rows` keyed the way the store file keys them,
 * `copy` for the two fenced blocks. A row's value is the first backticked value
 * in its last cell, with a trailing "(optional)" dropped — the shape every
 * document in this estate uses.
 */
export function parseListing(markdown) {
  const body = String(markdown ?? '').replace(/\r\n/g, '\n');
  const rows = {};
  for (const line of body.split('\n')) {
    const cells = line.match(/^\|\s*([^|]+?)\s*\|[^|]*\|(.*)\|\s*$/);
    if (!cells) continue;
    const [, field, rest] = cells;
    const key = Object.entries(TABLE_FIELDS).find(([, pattern]) => pattern.test(field.trim()))?.[0];
    if (!key || rows[key] !== undefined) continue;
    const value = rest.match(/`([^`]*)`/);
    if (!value) continue;
    rows[key] = value[1].replace(/\s*\(optional\)\s*$/i, '').trim();
  }
  const copy = {};
  for (const { key, heading } of COPY_FIELDS) copy[key] = fencedAfter(body, (text) => heading.test(text));
  return { rows, copy };
}

const ROW_LABELS = {
  name: 'Name',
  subtitle: 'Subtitle',
  keywords: 'Keywords',
  supportUrl: 'Support URL',
  marketingUrl: 'Marketing URL',
  privacyPolicyUrl: 'Privacy Policy URL',
  version: 'Version',
  bundleId: 'Bundle ID',
};

/**
 * Every way `store` and the parsed document disagree, as sentences a failing test
 * can print as they stand. `store.app` is compared with the document's Name row.
 */
export function compareListing(store, parsed, label = 'the listing document') {
  const problems = [];
  // A document with no table is one that carries only the fenced copy — this
  // repository's own listing is that shape, and store-state compares it. Rows are
  // checked whenever there is a table, so a table that dropped a field still fails.
  const hasTable = Object.keys(parsed.rows).length > 0;
  for (const [key, wanted] of hasTable ? Object.entries(store) : []) {
    if (typeof wanted !== 'string' || !wanted.trim()) continue;
    if (key !== 'app' && !ROW_LABELS[key]) continue;
    if (key === 'privacyPolicyUrl' || key === 'subscriptionGroup') continue;
    const rowKey = key === 'app' ? 'name' : key;
    const held = parsed.rows[rowKey];
    if (held === undefined) {
      if (REQUIRED_ROWS.includes(rowKey)) {
        problems.push(`${label} has no ${ROW_LABELS[rowKey]} row; the store file holds one`);
      }
      continue;
    }
    if (held !== wanted.trim()) {
      problems.push(
        `${label}'s ${ROW_LABELS[rowKey]} is ${JSON.stringify(held)}; the store file says ${JSON.stringify(wanted.trim())}`
      );
    }
  }

  for (const { key, name } of COPY_FIELDS) {
    const wanted = store[key];
    if (typeof wanted !== 'string' || !wanted.trim()) continue;
    const held = parsed.copy[key];
    if (held === undefined) {
      problems.push(`${label} has no fenced ${name} block; the store file holds ${key}`);
    } else if (held.trim() !== wanted.trim()) {
      problems.push(
        `${label}'s ${name} differs from the store file (${held.trim().length} vs ${wanted.trim().length} characters); ` +
          'copy the store file\'s wording into the block'
      );
    }
  }
  return problems;
}

/** A listing document that lives in another repository, by branch. Public repos,
 *  so no token is involved and a 404 means the path or the repository is wrong. */
export function rawUrl({ repo, path }, ref = 'main') {
  return `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
}

export async function fetchListing(listing, { ref = 'main', fetchImpl = fetch } = {}) {
  const url = rawUrl(listing, ref);
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.text();
}

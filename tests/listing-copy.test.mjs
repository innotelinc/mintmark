// Copy drift, across repositories: the listing document a person reads and
// approves, and the store file a release writes, are the same words in two
// places. Nothing generates one from the other — the documents live in the app's
// own repository (zapit's mobile/APP-STORE-LISTING.md, coursemate-ios's
// docs/APP-STORE-LISTING.md) — so they are compared here, field by field.
//
// The comparison itself is exercised against fixtures first (a spaced keyword
// list, a reworded description, a dropped heading), so this file proves the check
// catches drift; the per-app cases then run it over the real documents. Those
// documents are fetched from raw.githubusercontent, because they are not in this
// checkout. A machine without network cannot say whether they agree, so a fetch
// that fails at the network level is skipped with that reason printed; a 404 or a
// mismatch fails, because both of those the test can see.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { compareListing, fetchListing, parseListing, rawUrl } from '../mobile/scripts/listing-copy.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const SKIP = new Set(['node_modules', '.git']);

/** The root record and each app directory's file beside it. */
function storeFiles() {
  const found = ['store.json'];
  for (const entry of readdirSync(ROOT)) {
    if (SKIP.has(entry)) continue;
    const path = join(ROOT, entry, 'store.json');
    try {
      if (statSync(path).isFile()) found.push(`${entry}/store.json`);
    } catch {
      // Only directories that have no store file; nothing to check.
    }
  }
  return found;
}

const load = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

/** A listing document in the shape the estate uses: a table of fields with
 *  backticked values, then fenced copy under headings. */
function listingDoc({ name, subtitle, keywords, version, promotionalText, description, extra = '' }) {
  return [
    '# App Store listing',
    '',
    '| Field | Limit | Value |',
    '| --- | --- | --- |',
    `| Name | 30 | \`${name}\` |`,
    `| Subtitle | 30 | \`${subtitle}\` |`,
    `| Keywords | 100 | \`${keywords}\` |`,
    '| Version | — | `1.0` |',
    extra,
    '',
    '### Promotional text (170)',
    '',
    '```text',
    promotionalText,
    '```',
    '',
    '### Description (4000)',
    '',
    '```text',
    description,
    '```',
    '',
  ].join('\n');
}

const STORE = {
  app: 'CourseMate',
  subtitle: 'Answers during any lecture',
  keywords: 'study,lecture,notes,answers',
  version: '1.0',
  promotionalText: 'One broadcast and it keeps reading the course.',
  description: 'CourseMate reads whatever course is open.\n\n• Frames\n• Audio',
};

const GOOD = listingDoc({
  name: STORE.app,
  subtitle: STORE.subtitle,
  keywords: STORE.keywords,
  version: STORE.version,
  promotionalText: STORE.promotionalText,
  description: STORE.description,
});

describe('comparison', () => {
  it('passes a document that holds the store file\'s copy', () => {
    expect(compareListing(STORE, parseListing(GOOD))).toEqual([]);
  });

  it('catches a keyword list that grew spaces', () => {
    const doc = GOOD.replace(STORE.keywords, 'study notes,lecture,answers');
    const problems = compareListing(STORE, parseListing(doc));
    expect(problems.join('\n')).toMatch(/Keywords/);
  });

  it('catches a reworded description and names the lengths', () => {
    const doc = GOOD.replace('reads whatever course is open', 'reads whichever course is open');
    const problems = compareListing(STORE, parseListing(doc));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('Description');
    expect(problems[0]).toMatch(/\d+ vs \d+ characters/);
  });

  it('fails a document with no promotional text block', () => {
    const doc = GOOD.replace('### Promotional text (170)', '### Notes');
    const problems = compareListing(STORE, parseListing(doc));
    expect(problems.join('\n')).toMatch(/no fenced Promotional text/);
  });

  it('fails a document that dropped the subtitle row', () => {
    const doc = GOOD.split('\n').filter((line) => !line.startsWith('| Subtitle |')).join('\n');
    const problems = compareListing(STORE, parseListing(doc));
    expect(problems.join('\n')).toMatch(/no Subtitle row/);
  });

  it('compares only the copy when the document has no listing table', () => {
    const doc = [
      '# Listing',
      '',
      '## Description',
      '',
      '```text',
      STORE.description,
      '```',
      '',
      '## Promotional text',
      '',
      '```text',
      STORE.promotionalText,
      '```',
      '',
    ].join('\n');
    expect(compareListing(STORE, parseListing(doc))).toEqual([]);
  });

  it('ignores a field the store file does not carry', () => {
    const doc = listingDoc({ ...STORE, name: STORE.app, description: STORE.description });
    expect(compareListing({ ...STORE, privacyPolicyUrl: 'https://example.test/privacy' }, parseListing(doc))).toEqual(
      []
    );
  });
});

describe.each(storeFiles())('%s', (path) => {
  const store = load(path);

  it('records where its listing document lives', () => {
    const local = typeof store.listingDoc === 'string' && store.listingDoc;
    const remote = store.listing && typeof store.listing.repo === 'string' && typeof store.listing.path === 'string';
    expect(Boolean(local) || Boolean(remote), `${path} names no listing document`).toBe(true);
    if (local) expect(statSync(join(ROOT, local)).isFile(), `${path} points at ${local}, which is missing`).toBe(true);
    if (remote) expect(store.listing.repo, `${path} listing repo`).toMatch(/^[^/]+\/[^/]+$/);
  });

  it('holds the same copy as that document', async (context) => {
    const store = load(path);
    let markdown;
    if (typeof store.listingDoc === 'string') {
      markdown = readFileSync(join(ROOT, store.listingDoc), 'utf8');
    } else {
      const url = rawUrl(store.listing);
      try {
        markdown = await fetchListing(store.listing);
      } catch (err) {
        // A 404 or a bad path is drift the test can see; a connection failure is
        // this machine, not the document, so it is reported as a skip.
        if (String(err).includes('-> 4')) throw err;
        console.warn(`skipping ${path}: could not fetch ${url} (${err.message})`);
        context.skip();
        return;
      }
    }
    const problems = compareListing(store, parseListing(markdown), store.listing?.path || store.listingDoc);
    expect(problems, problems.join('\n')).toEqual([]);
  });
});

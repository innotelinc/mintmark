// Every store file, not only this repository's root one. `asc-create-release.mjs`
// takes a `--store` path and writes that copy straight onto App Store Connect, so
// a file in zapit/ or coursemate/ can fail a release at Apple with copy one
// character over a limit. `store-state.mjs` checks the root record only — it reads
// `store.json` and requires a listing document behind it — so the other apps'
// files are checked here: each parses, names what a release reads, and keeps every
// copy field inside App Store Connect's published limit.
//
// The limits are repeated rather than imported because `store-state.mjs` is a
// script that runs on import; the last case reads its constants out of the source
// and fails if the two ever disagree, so this file cannot drift from the check the
// daily job runs.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** App Store Connect's limits for one app's copy, in characters. */
const LIMITS = { whatsNew: 4000, description: 4000, subtitle: 30, promotionalText: 170, keywords: 100 };

/** App Store Connect's limits for a subscription's localized copy. */
const SUBSCRIPTION_LIMITS = { displayName: 45, description: 55 };

/**
 * How long an App Store name may be. This one is not copy — it is the name under
 * the icon, the one a release now applies from `app` — and Apple refuses anything
 * longer, so a file over the limit would fail every run instead of here.
 */
const NAME_LIMIT = 30;

const SKIP = new Set(['node_modules', '.git']);

/**
 * The root record and one file per app directory beside it — `zapit/store.json`,
 * `coursemate/store.json`. The runbook dispatches `-f store=<app>/store.json`, so
 * a directory one level deep is the shape to look for.
 */
function storeFiles() {
  const found = ['store.json'];
  for (const entry of readdirSync(ROOT)) {
    if (SKIP.has(entry)) continue;
    const path = join(ROOT, entry, 'store.json');
    try {
      if (statSync(path).isFile()) found.push(`${entry}/store.json`);
    } catch {
      // Not every directory has one; only file() failures are interesting.
    }
  }
  return found;
}

const FILES = storeFiles();

const load = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

it('finds the store files the release commands point at', () => {
  expect(FILES).toContain('store.json');
  expect(FILES).toContain('zapit/store.json');
  expect(FILES).toContain('coursemate/store.json');
});

describe.each(FILES)('%s', (path) => {
  it('is valid JSON and names what a release reads', () => {
    const store = load(path);
    // The creator resolves the app record from appId, the version from version and
    // the identifier from bundleId; a file missing one plans against nothing.
    for (const key of ['app', 'bundleId', 'version']) {
      expect(typeof store[key], `${path} has no string "${key}"`).toBe('string');
      expect(store[key].trim(), `${path} has an empty "${key}"`).not.toBe('');
    }
    expect(store.bundleId, `${path} bundleId`).toMatch(/^[A-Za-z0-9.-]+$/);
    expect(String(store.version), `${path} version`).toMatch(/^\d+(\.\d+){0,2}$/);
    if (store.platform !== undefined) expect(store.platform, `${path} platform`).toBe('IOS');
  });

  it("stays inside App Store Connect's copy limits", () => {
    const store = load(path);
    for (const [key, max] of Object.entries(LIMITS)) {
      if (store[key] === undefined) continue;
      expect(typeof store[key], `${path} ${key} must be a string`).toBe('string');
      const length = store[key].length;
      expect(length, `${path} ${key} is ${length} characters; Apple allows ${max}`).toBeLessThanOrEqual(max);
    }
    // Apple takes keywords as a comma-separated list with no spaces at all: a
    // spaced list fails the write even when the length is inside the limit.
    if (typeof store.keywords === 'string') {
      expect(store.keywords, `${path} keywords hold whitespace`).not.toMatch(/\s/);
    }
    // A bundle id that is not the app's would reserve or release the wrong app.
    expect(store.bundleId, `${path} bundleId`).toBe(store.bundleId.trim());
  });

  it("keeps its app name inside Apple's 30-character limit", () => {
    const store = load(path);
    const length = store.app.length;
    expect(length, `${path} app is ${length} characters; Apple allows ${NAME_LIMIT}`).toBeLessThanOrEqual(
      NAME_LIMIT
    );
    // Padded whitespace would count toward Apple's limit and show in the listing.
    expect(store.app, `${path} app has leading or trailing space`).toBe(store.app.trim());
    // The release job refuses a longer name before it writes, so this is the same
    // rule seen earlier: `asc-create-release.mjs` compares against 30.
    const source = readFileSync(join(ROOT, 'mobile/scripts/asc-create-release.mjs'), 'utf8');
    expect(source, 'asc-create-release.mjs no longer refuses a name over 30').toContain('NAME.length > 30');
  });

  it('keeps a subscription\'s copy inside its limits', () => {
    const store = load(path);
    if (store.subscriptions === undefined) return;
    expect(Array.isArray(store.subscriptions), `${path} subscriptions must be an array`).toBe(true);
    for (const product of store.subscriptions) {
      expect(typeof product?.productId, `${path} subscription has no productId`).toBe('string');
      for (const [key, max] of Object.entries(SUBSCRIPTION_LIMITS)) {
        if (product[key] === undefined) continue;
        const length = product[key].length;
        expect(
          length,
          `${path} ${product.productId} ${key} is ${length} characters; Apple allows ${max}`
        ).toBeLessThanOrEqual(max);
      }
    }
  });
});

it("uses the same limits store-state.mjs enforces on the root record", () => {
  const source = readFileSync(join(ROOT, 'mobile/scripts/store-state.mjs'), 'utf8');
  const numbers = (name) => {
    const block = source.match(new RegExp(`const ${name} = \\{([^}]+)\\}`));
    expect(block, `store-state.mjs declares no ${name}`).not.toBeNull();
    return Object.fromEntries([...block[1].matchAll(/(\w+):\s*(\d+)/g)].map(([, key, value]) => [key, Number(value)]));
  };
  expect(numbers('LIMITS')).toEqual(LIMITS);
  expect(numbers('SUBSCRIPTION_LIMITS')).toEqual(SUBSCRIPTION_LIMITS);
});

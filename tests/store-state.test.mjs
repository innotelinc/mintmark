// Copy drift: mobile/scripts/store-state.mjs compares the copy under the listing's
// "## What's New", "## Description", "## Subtitle", "## Promotional text" and
// "## Keywords" headings with store.json's matching keys, because that copy is
// what a release writes onto App Store Connect and what a reader copies into it.
// The script resolves the repository from its
// own location rather than the working directory, so each case builds a throwaway
// checkout — the script, a .git marker, a store record completed the way 1.2's
// will read once a build is attached, and the real listing — and runs the script
// there. Nothing in the checkout under test is touched.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'mobile/scripts/store-state.mjs');
const LISTING = 'mobile/STORE-LISTING.md';

/** Checkouts made by a case, removed after it. */
const checkouts = [];

function run(root, ...args) {
  return spawnSync(process.execPath, [join(root, 'mobile/scripts/store-state.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

const readListing = (root) => readFileSync(join(root, LISTING), 'utf8');
const writeListing = (root, body) => writeFileSync(join(root, LISTING), body);

/** The repository's record, completed as it will be once the 1.2 version record
 *  and a build exist: store.json deliberately leaves these out until then. */
function fixtureStore() {
  const store = JSON.parse(readFileSync(join(ROOT, 'store.json'), 'utf8'));
  store.versionId = '00000000-0000-0000-0000-000000000001';
  store.build = '15';
  store.state = 'PREPARE_FOR_SUBMISSION';
  delete store.releasedAt;
  return store;
}

/** A throwaway checkout whose listing table already matches its store.json, so a
 *  failure in a case can only be the copy under test. */
function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'store-state-'));
  checkouts.push(root);
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'mobile/scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'mobile/scripts/store-state.mjs'));
  // --verify-live reads the Pro product ids from the shared config.
  mkdirSync(join(root, 'src/shared'), { recursive: true });
  copyFileSync(join(ROOT, 'src/shared/config.ts'), join(root, 'src/shared/config.ts'));
  const store = fixtureStore();
  writeFileSync(join(root, 'store.json'), `${JSON.stringify(store, null, 2)}\n`);
  writeFileSync(join(root, LISTING), readFileSync(join(ROOT, LISTING), 'utf8'));

  const written = run(root, '--write');
  expect(written.status, written.stderr).toBe(0);
  return { root, store };
}

/** store.json's copy with one letter changed. The length is untouched, so a
 *  failure can only come from the drift check reading the wording. */
function reword(copy) {
  const word = copy.match(/[A-Za-z]{3,}/);
  expect(word, `${copy} has no word to reword`).not.toBeNull();
  const [first] = word;
  return copy.replace(first, `${first[0] === 'Z' ? 'Y' : 'Z'}${first.slice(1)}`);
}

/** The listing headings whose copy store.json holds, by store key. */
const COPIES = {
  whatsNew: { name: "What's New", pattern: /^##\s+What's New\b/m },
  description: { name: 'Description', pattern: /^##\s+Description\b/m },
  subtitle: { name: 'Subtitle', pattern: /^##\s+Subtitle\b/m },
  promotionalText: { name: 'Promotional text', pattern: /^##\s+Promotional text\b/m },
  keywords: { name: 'Keywords', pattern: /^##\s+Keywords\b/m },
};

/** The fenced block that holds one copy the listing repeats. */
function copyBounds(body, key) {
  const { name, pattern } = COPIES[key];
  const heading = body.search(pattern);
  expect(heading, `the listing has no "## ${name}" heading`).toBeGreaterThan(-1);
  const open = body.indexOf('```', heading);
  const firstLine = body.indexOf('\n', open + 3);
  const close = body.indexOf('```', open + 3);
  expect(close, `the listing has no fenced ${name} block`).toBeGreaterThan(firstLine);
  return { open, close };
}

afterEach(() => {
  while (checkouts.length) rmSync(checkouts.pop(), { recursive: true, force: true });
});

/** Rewrite one copy block with the copy store.json holds, reworded: same words
 *  except one letter, so the length the message prints does not change. */
function rewordOne(root, store, key) {
  const copy = store[key].trim();
  const body = readListing(root);
  const { open, close } = copyBounds(body, key);
  const block = body.slice(open, close);
  expect(block, `${COPIES[key].name} does not hold store.json's copy`).toContain(copy);
  writeListing(root, body.slice(0, open) + block.replace(copy, reword(copy)) + body.slice(close));
  return copy.length;
}

/** A checkout that already passes, carrying a replacement copy for one field in
 *  both store.json and the listing, so a failure can only come from another
 *  check on that field (its App Store Connect length limit, say). `make` gets
 *  the copy store.json holds, so a longer one can be grown from the real
 *  text rather than spelled out. */
function checkoutWithCopy(key, make) {
  const { root } = checkout();
  const path = join(root, 'store.json');
  const store = JSON.parse(readFileSync(path, 'utf8'));
  const original = store[key].trim();
  const copy = typeof make === 'function' ? make(original) : make;
  store[key] = copy;
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);

  const body = readListing(root);
  const { open, close } = copyBounds(body, key);
  const block = body.slice(open, close);
  expect(block, `${COPIES[key].name} does not hold store.json's copy`).toContain(original);
  writeListing(root, body.slice(0, open) + block.replace(original, copy) + body.slice(close));
  return { root, copy };
}

/** The generated block prints the What's New length, so a longer copy has to
 *  update that row too, or the block check fails beside the limit under test. */
function syncWhatsNewRow(root, copy) {
  const body = readListing(root);
  const row = body.match(/^\| What's New \| \d+ characters \|$/m);
  expect(row, "the generated block has no What's New row").not.toBeNull();
  writeListing(root, body.replace(row[0], `| What's New | ${copy.length} characters |`));
}

/** A passing checkout whose store.json carries a replacement for one piece of a
 *  Pro product's copy. Nothing in the listing repeats it, so the only check that
 *  can fail is the record's own limit on that field. */
function checkoutWithSubscription(productId, key, make) {
  const { root } = checkout();
  const path = join(root, 'store.json');
  const store = JSON.parse(readFileSync(path, 'utf8'));
  const product = store.subscriptions.find((row) => row.productId === productId);
  const original = product[key];
  const copy = typeof make === 'function' ? make(original) : make;
  product[key] = copy;
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);
  return { root, copy };
}

/** Delete the fenced block holding one copy, leaving the rest of the listing. */
function dropOne(root, key) {
  const body = readListing(root);
  const { open, close } = copyBounds(body, key);
  writeListing(root, body.slice(0, open) + body.slice(close + 3));
}

describe("the listing's copies of store.json", () => {
  it('passes when each is the copy store.json holds', () => {
    const { root } = checkout();
    const result = run(root);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it("fails when the What's New copy is reworded, even at the same length", () => {
    const { root, store } = checkout();
    const length = rewordOne(root, store, 'whatsNew');
    const result = run(root);

    // One failure only: the generated table still agrees, so what is left is the
    // wording. The count is unchanged, which is why the copy is compared as text.
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain("What's New copy differs from store.json whatsNew");
    expect(result.stderr).toContain(`${length} vs ${length} characters`);
    expect(result.stderr).toContain('under "## What\'s New"');
  });

  it('fails when the description copy is reworded, even at the same length', () => {
    const { root, store } = checkout();
    const length = rewordOne(root, store, 'description');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('Description copy differs from store.json description');
    expect(result.stderr).toContain(`${length} vs ${length} characters`);
    expect(result.stderr).toContain('under "## Description"');
  });

  it('fails when the subtitle copy is reworded, even at the same length', () => {
    const { root, store } = checkout();
    const length = rewordOne(root, store, 'subtitle');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('Subtitle copy differs from store.json subtitle');
    expect(result.stderr).toContain(`${length} vs ${length} characters`);
    expect(result.stderr).toContain('under "## Subtitle"');
  });

  it('fails when the promotional text copy is reworded, even at the same length', () => {
    const { root, store } = checkout();
    const length = rewordOne(root, store, 'promotionalText');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      'Promotional text copy differs from store.json promotionalText'
    );
    expect(result.stderr).toContain(`${length} vs ${length} characters`);
    expect(result.stderr).toContain('under "## Promotional text"');
  });

  it('fails when the keywords copy is reworded, even at the same length', () => {
    const { root, store } = checkout();
    const length = rewordOne(root, store, 'keywords');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('Keywords copy differs from store.json keywords');
    expect(result.stderr).toContain(`${length} vs ${length} characters`);
    expect(result.stderr).toContain('under "## Keywords"');
  });

  it("fails when the fenced What's New block is gone", () => {
    const { root } = checkout();
    dropOne(root, 'whatsNew');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain("has no fenced What's New block");
  });

  it("fails when the subtitle is over App Store Connect's 30 characters", () => {
    const { root, copy } = checkoutWithCopy(
      'subtitle',
      'Grade every coin from one clear photograph, free'
    );
    const result = run(root);

    // The listing holds the same over-long subtitle, so the drift check passes
    // and the limit is the only thing left to fail.
    expect(copy.length).toBeGreaterThan(30);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json subtitle is ${copy.length} characters; App Store Connect allows 30`
    );
  });

  it("fails when the keywords are over App Store Connect's 100 characters", () => {
    const { root, copy } = checkoutWithCopy('keywords', (keywords) => `${keywords},bullion`);
    const result = run(root);

    expect(copy.length).toBeGreaterThan(100);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json keywords is ${copy.length} characters; App Store Connect allows 100`
    );
  });

  it('fails when the keywords hold a space, which App Store Connect rejects', () => {
    const { root, copy } = checkoutWithCopy('keywords', (keywords) =>
      // Eight keywords fit even with a space after each comma, so the 100-character
      // limit stays quiet and the separator is the only thing left to fail.
      keywords.split(',').slice(0, 8).join(', ')
    );
    const result = run(root);

    expect(copy).toContain(', ');
    expect(copy.length).toBeLessThanOrEqual(100);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      'store.json keywords hold whitespace; App Store Connect wants them comma separated with no spaces'
    );
  });

  it("fails when the promotional text is over App Store Connect's 170 characters", () => {
    const { root, copy } = checkoutWithCopy(
      'promotionalText',
      (text) => `${text} Mintmark Pro raises the daily limit.`
    );
    const result = run(root);

    expect(copy.length).toBeGreaterThan(170);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json promotionalText is ${copy.length} characters; App Store Connect allows 170`
    );
  });

  it("fails when the description is over App Store Connect's 4000 characters", () => {
    const { root, copy } = checkoutWithCopy('description', (text) => `${text}\n\n${text}`);
    const result = run(root);

    expect(copy.length).toBeGreaterThan(4000);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json description is ${copy.length} characters; App Store Connect allows 4000`
    );
  });

  it("fails when What's New is over App Store Connect's 4000 characters", () => {
    const { root, copy } = checkoutWithCopy('whatsNew', (text) =>
      Array(10).fill(text).join('\n\n')
    );
    syncWhatsNewRow(root, copy);
    const result = run(root);

    expect(copy.length).toBeGreaterThan(4000);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json whatsNew is ${copy.length} characters; App Store Connect allows 4000`
    );
  });

  it("fails when a Pro display name is over App Store Connect's 45 characters", () => {
    const { root, copy } = checkoutWithSubscription(
      'us.inotel.mintmark.pro.monthly',
      'displayName',
      (name) => `${name} for collectors who appraise every day`
    );
    const result = run(root);

    expect(copy.length).toBeGreaterThan(45);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json's us.inotel.mintmark.pro.monthly displayName is ${copy.length} ` +
        'characters; App Store Connect allows 45'
    );
  });

  it("fails when a Pro description is over App Store Connect's 55 characters", () => {
    const { root, copy } = checkoutWithSubscription(
      'us.inotel.mintmark.pro.yearly',
      'description',
      (description) => `${description} Cancel any time in Settings.`
    );
    const result = run(root);

    expect(copy.length).toBeGreaterThan(55);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `store.json's us.inotel.mintmark.pro.yearly description is ${copy.length} ` +
        'characters; App Store Connect allows 55'
    );
  });

  it('fails when the fenced Description block is gone', () => {
    const { root } = checkout();
    dropOne(root, 'description');
    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('has no fenced Description block');
  });
});

// ------------------------------------------------------------------ --handoff

describe('the App Store Connect hand-off', () => {
  it('prints every field the copy goes into, with its count', () => {
    const { root, store } = checkout();
    const result = run(root, '--handoff');

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    for (const [where, key, limit] of [
      ['App Information → Subtitle', 'subtitle', 30],
      ['Version page → Promotional Text', 'promotionalText', 170],
      ['Version page → Description', 'description', 4000],
      ['Version page → Keywords', 'keywords', 100],
      ["Version page → What's New in This Version", 'whatsNew', 4000],
    ]) {
      expect(result.stdout).toContain(`## ${where} — ${store[key].length} / ${limit} characters`);
      expect(result.stdout, `${where} does not print store.json's exact copy`).toContain(
        `\`\`\`text\n${store[key]}\n\`\`\``
      );
    }
  });

  it("prints each Pro subscription's copy with its own limits", () => {
    const { root } = checkout();
    const store = JSON.parse(readFileSync(join(root, 'store.json'), 'utf8'));
    const result = run(root, '--handoff');

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(store.subscriptions).toHaveLength(2);
    for (const product of store.subscriptions) {
      expect(product.description.length).toBeLessThanOrEqual(55);
      expect(product.displayName.length).toBeLessThanOrEqual(45);
      expect(result.stdout).toContain(`## Subscription ${product.productId}`);
      expect(result.stdout).toContain(
        `### Display Name — ${product.displayName.length} / 45 characters`
      );
      expect(result.stdout).toContain(
        `### Description — ${product.description.length} / 55 characters`
      );
      expect(result.stdout).toContain(`\`\`\`text\n${product.description}\n\`\`\``);
    }
  });

  it('still prints the copy before the version record exists', () => {
    // The paste happens before App Store Connect has a version or a build, so the
    // report cannot require the fields that only exist afterwards. The 1.2 record
    // carries them now, so the case takes them back out of a throwaway checkout.
    const { root } = checkout();
    const path = join(root, 'store.json');
    const store = JSON.parse(readFileSync(path, 'utf8'));
    for (const key of ['versionId', 'build', 'state', 'releasedAt']) delete store[key];
    writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);

    const result = run(root, '--handoff');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('not recorded yet');
    expect(result.stdout).toContain(`## Version page → Description — ${store.description.length} / 4000`);
  });
});

// ------------------------------------------------------------ --verify-live
// The read-only comparison asks App Store Connect what it holds for the version
// and compares that with store.json, so it is the only check that can see a copy
// that was pasted into the live listing wrongly. Nothing here touches the network:
// each checkout gets a stand-in App Store Connect, loaded ahead of the script with
// node's --import, that answers the few GETs it makes in Apple's shapes.

/** A real P-256 key, so the script's ES256 signing runs for real. */
const PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

/** The version id the fixture's store.json pins. */
const VERSION_ID = '00000000-0000-0000-0000-000000000001';

const STUB = `import { readFileSync } from 'node:fs';
const table = JSON.parse(readFileSync(process.env.STUB_RESPONSES, 'utf8'));
globalThis.fetch = async (url) => {
  const path = String(url).replace('https://api.appstoreconnect.apple.com', '');
  const hit = table.find((row) => path.includes(row.match));
  if (!hit) throw new Error('the stubbed App Store Connect answers nothing for ' + path);
  return new Response(JSON.stringify(hit.body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
`;

/** What Apple holds for the fixture's 1.2 version: the record, the build, and the
 *  copy split across the version localization, the app information and each
 *  subscription's localization. The subscription copy comes from store.json's
 *  `subscriptions` entries, so a case can reword one and expect a mismatch. */
function appleHolds(store) {
  const proCopy = (productId) => {
    const product = store.subscriptions.find((row) => row.productId === productId);
    return { locale: 'en-US', name: product.displayName, description: product.description };
  };
  const version = {
    type: 'appStoreVersions',
    id: VERSION_ID,
    attributes: { versionString: '1.2', appStoreState: 'PREPARE_FOR_SUBMISSION' },
  };
  return [
    {
      match: '/appStoreVersionLocalizations',
      body: {
        data: [
          {
            type: 'appStoreVersionLocalizations',
            id: 'localization-1',
            attributes: {
              locale: 'en-US',
              description: store.description,
              promotionalText: store.promotionalText,
              whatsNew: store.whatsNew,
              keywords: store.keywords,
            },
          },
        ],
      },
    },
    {
      match: '/appInfos',
      body: {
        data: [{ type: 'appInfos', id: 'info-1', attributes: { state: 'READY_FOR_DISTRIBUTION' } }],
        included: [
          {
            type: 'appInfoLocalizations',
            id: 'info-localization-1',
            attributes: { locale: 'en-US', subtitle: store.subtitle },
          },
        ],
      },
    },
    {
      match: '?include=build',
      body: {
        data: version,
        included: [{ type: 'builds', id: 'build-1', attributes: { version: '15', processingState: 'VALID' } }],
      },
    },
    { match: '/appStoreVersions?filter', body: { data: [version] } },
    {
      match: '/subscriptions/sub-monthly/subscriptionLocalizations',
      body: {
        data: [
          {
            type: 'subscriptionLocalizations',
            id: 'sub-localization-1',
            attributes: proCopy('us.inotel.mintmark.pro.monthly'),
          },
        ],
      },
    },
    {
      match: '/subscriptions/sub-yearly/subscriptionLocalizations',
      body: {
        data: [
          {
            type: 'subscriptionLocalizations',
            id: 'sub-localization-2',
            attributes: proCopy('us.inotel.mintmark.pro.yearly'),
          },
        ],
      },
    },
    {
      match: '/subscriptionGroups',
      body: {
        data: [
          { type: 'subscriptionGroups', id: 'group-1', attributes: { referenceName: 'Mintmark Pro' } },
        ],
        included: [
          {
            type: 'subscriptions',
            id: 'sub-monthly',
            attributes: {
              name: 'Mintmark Pro Monthly',
              productId: 'us.inotel.mintmark.pro.monthly',
              state: 'READY_TO_SUBMIT',
            },
          },
          {
            type: 'subscriptions',
            id: 'sub-yearly',
            attributes: {
              name: 'Mintmark Pro Yearly',
              productId: 'us.inotel.mintmark.pro.yearly',
              state: 'READY_TO_SUBMIT',
            },
          },
        ],
      },
    },
  ];
}

/** One entry of a stub table, by its match string. */
const answer = (table, match) => {
  const row = table.find((entry) => entry.match === match);
  expect(row, `the stub table has no ${match} answer`).not.toBeNull();
  return row.body;
};

/** Run the script in a checkout against the stand-in API, with the arguments given. */
function runStubbed(root, table, ...args) {
  const stub = join(root, 'asc-stub.mjs');
  const responses = join(root, 'asc-responses.json');
  writeFileSync(stub, STUB);
  writeFileSync(responses, JSON.stringify(table));
  return spawnSync(
    process.execPath,
    ['--import', pathToFileURL(stub).href, join(root, 'mobile/scripts/store-state.mjs'), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        STUB_RESPONSES: responses,
        ASC_KEY_ID: 'STUBKEY123',
        ASC_ISSUER_ID: '00000000-0000-0000-0000-00000000000a',
        ASC_PRIVATE_KEY: PEM,
      },
    }
  );
}

/** --verify-live in a checkout, optionally after changing what Apple is said to hold. */
function verifyLive(root, store, edit = (table) => table) {
  return runStubbed(root, edit(appleHolds(store)), '--verify-live');
}

describe('the read-only comparison with App Store Connect', () => {
  it('passes when Apple holds the record and the copy store.json has', () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it("fails when Apple's description is not store.json's", () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store, (table) => {
      table[0].body.data[0].attributes.description = `${store.description} Also on iPad.`;
      return table;
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      "App Store Connect's en-US version description differs from store.json description"
    );
  });

  it("fails when Apple's subtitle is not store.json's, which lives on the app information", () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store, (table) => {
      table[1].body.included[0].attributes.subtitle = 'Grade coins from a photo';
      return table;
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      "App Store Connect's en-US app information subtitle differs from store.json subtitle"
    );
  });

  it('fails when a Pro product does not exist at Apple', () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store, (table) => {
      const group = answer(table, '/subscriptionGroups');
      group.included = group.included.filter(
        (row) => row.attributes.productId !== 'us.inotel.mintmark.pro.yearly'
      );
      return table;
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('App Store Connect has no subscription us.inotel.mintmark.pro.yearly');
  });

  it('fails when a Pro product is not ready to submit', () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store, (table) => {
      const group = answer(table, '/subscriptionGroups');
      group.included[0].attributes.state = 'MISSING_METADATA';
      return table;
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain('subscription us.inotel.mintmark.pro.monthly is MISSING_METADATA');
    expect(result.stderr).toContain('to be READY_TO_SUBMIT');
  });

  it('fails when Apple holds a Pro product store.json does not record', () => {
    const { root, store } = checkout();
    // Apple still holds both products and their copy; store.json has lost the
    // yearly entry, so there is no wording to compare Apple's against.
    const path = join(root, 'store.json');
    const onDisk = JSON.parse(readFileSync(path, 'utf8'));
    onDisk.subscriptions = onDisk.subscriptions.filter(
      (row) => row.productId !== 'us.inotel.mintmark.pro.yearly'
    );
    writeFileSync(path, `${JSON.stringify(onDisk, null, 2)}\n`);

    const result = verifyLive(root, store);

    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      "store.json's subscriptions has no us.inotel.mintmark.pro.yearly"
    );
  });

  it("fails when a Pro product's display name is reworded, even at the same length", () => {
    const { root, store } = checkout();
    const product = store.subscriptions.find(
      (row) => row.productId === 'us.inotel.mintmark.pro.monthly'
    );
    const name = reword(product.displayName);
    const result = verifyLive(root, store, (table) => {
      const localizations = answer(table, '/subscriptions/sub-monthly/subscriptionLocalizations');
      localizations.data[0].attributes.name = name;
      return table;
    });

    // Same length, so the 45-character limit stays quiet and the wording is the
    // only thing left to fail.
    expect(name).not.toBe(product.displayName);
    expect(name).toHaveLength(product.displayName.length);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      "subscription us.inotel.mintmark.pro.monthly's en-US display name differs from store.json's " +
        `(${name.length} vs ${product.displayName.length} characters)`
    );
  });

  it("fails when a Pro product's description is reworded, even at the same length", () => {
    const { root, store } = checkout();
    const product = store.subscriptions.find(
      (row) => row.productId === 'us.inotel.mintmark.pro.yearly'
    );
    const description = reword(product.description);
    const result = verifyLive(root, store, (table) => {
      const localizations = answer(table, '/subscriptions/sub-yearly/subscriptionLocalizations');
      localizations.data[0].attributes.description = description;
      return table;
    });

    expect(description).not.toBe(product.description);
    expect(description).toHaveLength(product.description.length);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      "subscription us.inotel.mintmark.pro.yearly's en-US description differs from store.json's " +
        `(${description.length} vs ${product.description.length} characters)`
    );
  });

  it("fails when a Pro product's display name is over 45 characters", () => {
    const { root, store } = checkout();
    const name = 'Mintmark Pro Yearly Coin Appraisal Subscription';
    const result = verifyLive(root, store, (table) => {
      const localizations = answer(table, '/subscriptions/sub-yearly/subscriptionLocalizations');
      localizations.data[0].attributes.name = name;
      return table;
    });

    expect(name.length).toBeGreaterThan(45);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `subscription us.inotel.mintmark.pro.yearly's en-US display name is ${name.length} ` +
        'characters; App Store Connect allows 45'
    );
  });

  it("fails when a Pro product's description is over 55 characters", () => {
    const { root, store } = checkout();
    const description =
      '100 coin appraisals a day instead of 25. Everything else in the app stays free, forever.';
    const result = verifyLive(root, store, (table) => {
      const localizations = answer(table, '/subscriptions/sub-monthly/subscriptionLocalizations');
      localizations.data[0].attributes.description = description;
      return table;
    });

    expect(description.length).toBeGreaterThan(55);
    expect(result.status).not.toBe(0);
    expect(result.stderr.match(/::error::/g)).toHaveLength(1);
    expect(result.stderr).toContain(
      `subscription us.inotel.mintmark.pro.monthly's en-US description is ${description.length} ` +
        'characters; App Store Connect allows 55'
    );
  });

  it('fails when the version has no localization yet', () => {
    const { root, store } = checkout();
    const result = verifyLive(root, store, (table) => {
      table[0].body.data = [];
      return table;
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('App Store Connect has no en-US localization for 1.2');
  });
});

// ------------------------------------------------- other apps' store files
// The scheduled job checks every app's store file, not only this repository's, so
// a version record Apple has stopped matching fails there instead of only in a
// release plan somebody ran by hand.

/** CourseMate's file as the estate holds it: no appId — the app is resolved from
 *  the bundle id — and the version record a release plan published. */
function otherStore() {
  return {
    app: 'CourseMate for iOS',
    bundleId: 'us.innotel.coursemate',
    listing: { repo: 'innotelinc/coursemate-ios', path: 'docs/APP-STORE-LISTING.md', transcribed: false },
    platform: 'IOS',
    version: '1.0',
    versionId: '00000000-0000-0000-0000-0000000000c1',
    build: '122',
    state: 'PREPARE_FOR_SUBMISSION',
    notes: 'a fixture',
  };
}

/** The stand-in App Store Connect for that app: one version carrying one build. */
function courseMateHolds(store) {
  const version = {
    type: 'appStoreVersions',
    id: store.versionId,
    attributes: { versionString: '1.0', appStoreState: 'PREPARE_FOR_SUBMISSION' },
  };
  return [
    {
      match: '/apps?filter[bundleId]=',
      body: {
        data: [
          { type: 'apps', id: '6829340734', attributes: { bundleId: 'us.innotel.coursemate' } },
        ],
      },
    },
    {
      match: '?include=build',
      body: {
        data: version,
        included: [
          { type: 'builds', id: 'build-122', attributes: { version: '122', processingState: 'VALID' } },
        ],
      },
    },
    { match: '/appStoreVersions?filter', body: { data: [version] } },
  ];
}

/** A checkout that also holds CourseMate's store file. */
function checkoutWithOther() {
  const { root } = checkout();
  const other = otherStore();
  mkdirSync(join(root, 'coursemate'), { recursive: true });
  writeFileSync(join(root, 'coursemate/store.json'), `${JSON.stringify(other, null, 2)}\n`);
  return { root, other };
}

describe("another app's store file", () => {
  it('verifies its version, build and state, resolving the app from the bundle id', () => {
    const { root, other } = checkoutWithOther();
    const result = runStubbed(
      root,
      courseMateHolds(other),
      '--store',
      'coursemate/store.json',
      '--verify-live'
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('coursemate/store.json: the listing is innotelinc/coursemate-ios');
  });

  it('fails when Apple attaches a different build, naming that file', () => {
    const { root, other } = checkoutWithOther();
    const table = courseMateHolds(other);
    table.find((row) => row.match === '?include=build').body.included[0].attributes.version = '121';
    const result = runStubbed(
      root,
      table,
      '--store',
      'coursemate/store.json',
      '--verify-live'
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'coursemate/store.json says 1.0 is on build 122; Apple has build 121 attached'
    );
  });

  it('checks every store file with --all, and names the one that fails', () => {
    const { root } = checkoutWithOther();
    const path = join(root, 'coursemate/store.json');
    const file = JSON.parse(readFileSync(path, 'utf8'));
    file.state = 'SHIPPED';
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);

    const result = run(root, '--all');

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('checking 2 store file(s): store.json, coursemate/store.json');
    expect(result.stderr).toContain(
      'coursemate/store.json state "SHIPPED" is not an App Store version state'
    );
    expect(result.stderr).toContain('1 of 2 store file(s) failed their checks: coursemate/store.json');
  });
});

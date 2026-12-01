#!/usr/bin/env node
/**
 * store-state.mjs — one record of what Apple holds for this app, and the checks
 * that keep the repository honest about it.
 *
 * `store.json` at the repository root is the single source: the App Store
 * workflow reads its app id, version id and build instead of carrying copies;
 * the listing document carries a block generated from it; the copy that listing
 * repeats for What's New, Description, the subtitle, the promotional text and the
 * keywords is compared with store.json's; and the scheduled job reads the same
 * file and asks Apple whether it is still true.
 *
 *   node scripts/store-state.mjs                      # check the record and the listing block
 *   node scripts/store-state.mjs --write              # rewrite the listing block from store.json
 *   node scripts/store-state.mjs --verify-live        # ask App Store Connect and compare
 *   node scripts/store-state.mjs --all --verify-live  # every app's store file, compared in turn
 *   node scripts/store-state.mjs --store <file>       # another app's file (default store.json)
 *   node scripts/store-state.mjs --github-env         # print APP_ID/VERSION_ID/BUILD_NUMBER for $GITHUB_ENV
 *   node scripts/store-state.mjs --handoff            # print the copy each App Store Connect field needs
 *
 * `--store` checks another app's file in this repository (`coursemate/store.json`,
 * `zapit/store.json`): an id those files carry is compared with Apple's, and one
 * they leave out is not a claim, so it is not compared. Their listing copy lives
 * in their own repository and is held to the file by tests/listing-copy.test.mjs,
 * so only the version record is compared with App Store Connect here. `--all`
 * runs this script once per file, which is what the scheduled job does.
 *
 * The record check also holds the Pro subscriptions' copy to Apple's 45 and 55
 * characters, so copy the hand-off prints is copy Apple will take.
 *
 * `--verify-live` compares what Apple holds with store.json, field by field: the
 * version, its state, the attached build and the version id; the copy — the
 * description, promotional text, What's New and keywords on the version's
 * localization, and the subtitle on the app information, which is where App Store
 * Connect keeps each one; and the two Mintmark Pro subscriptions, each of which has
 * to be READY_TO_SUBMIT with a display name and description inside Apple's 45 and
 * 55 characters and holding store.json's wording, or 1.2's paywall ships with
 * nothing to buy or sells it under copy nobody reviewed. A hand-paste that dropped
 * a sentence is then caught by the daily run instead of by a reader of the live
 * listing.
 *
 * `--verify-live` needs ASC_KEY_ID, ASC_ISSUER_ID and ASC_PRIVATE_KEY, and only
 * ever issues GETs: this file cannot change anything at Apple.
 */

import { spawnSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.appstoreconnect.apple.com';
const HERE = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const WRITE = has('--write');
const VERIFY_LIVE = has('--verify-live');
const GITHUB_ENV = has('--github-env');
const PRINT_HANDOFF = has('--handoff');
const ALL = has('--all');
const SUMMARY = value('--summary');

/** The App Store states a version can be in, as App Store Connect spells them. */
const STATES = [
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_SUBMISSION',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'UNRESOLVED_ISSUES',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PROCESSING_FOR_DISTRIBUTION',
  'READY_FOR_SALE',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
  'INVALID_BINARY',
  'REPLACED_WITH_NEW_VERSION',
];

/** True when one version string is newer than another, numerically, segment by segment. */
function newer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Walk up to the checkout root, so the script works from any working directory. */
function repoRoot() {
  let dir = HERE;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}


/** stdout and stderr are pipes on a runner and this script exits explicitly, so
 *  every line is written synchronously: a buffered console.log is silently lost
 *  when process.exit() runs before the flush. */
function say(line = '') {
  writeSync(1, `${line}\n`);
}
function warn(line) {
  writeSync(2, `${line}\n`);
}

const ROOT = repoRoot();
const STORE_FILE = (value('--store') || 'store.json').trim();
const STORE_PATH = resolve(ROOT, STORE_FILE);
/** The file as a reader names it: `store.json` or `coursemate/store.json`. */
const STORE_LABEL = relative(ROOT, STORE_PATH) || STORE_PATH;
/** This repository's own record: the version job reads its appId, version id and
 *  build from it, so it has to carry all of them, and its listing block is here. */
const OWN_STORE = STORE_LABEL === 'store.json';

function die(message) {
  warn(`::error::${message}`);
  process.exit(1);
}

/** Every app's store file in the checkout: this repository's own, then one per app
 *  directory. `--all` checks each in a run of its own, so one app's failure cannot
 *  stop the next app's check from running. */
function storeFiles() {
  const files = ['store.json'];
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (existsSync(join(ROOT, entry.name, 'store.json'))) files.push(`${entry.name}/store.json`);
  }
  return files.sort((a, b) =>
    a === 'store.json' ? -1 : b === 'store.json' ? 1 : a.localeCompare(b)
  );
}

if (ALL) {
  if (value('--store')) die('--all reads every store file; drop --store');
  const files = storeFiles();
  say(`checking ${files.length} store file(s): ${files.join(', ')}`);
  const failed = [];
  for (const file of files) {
    const flags = ['--store', file];
    if (VERIFY_LIVE) flags.push('--verify-live');
    if (SUMMARY) flags.push('--summary', SUMMARY);
    // The child is this same script, so each file is checked by the code a
    // single-file run uses. --import flags travel with the parent's execArgv, or a
    // test's stand-in App Store Connect would be lost and the child reach Apple.
    const result = spawnSync(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), ...flags],
      { stdio: 'inherit' }
    );
    if (result.status !== 0) failed.push(file);
  }
  if (failed.length) {
    die(`${failed.length} of ${files.length} store file(s) failed their checks: ${failed.join(', ')}`);
  }
  say(`all ${files.length} store file(s) pass`);
  process.exit(0);
}

if (!existsSync(STORE_PATH)) die(`no ${STORE_LABEL} at ${STORE_PATH}`);
let store;
try {
  store = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
} catch (err) {
  die(`${STORE_LABEL} is not valid JSON: ${err.message}`);
}

// ---------------------------------------------------------------- the record

// Every verified file has to name the app and the version it is a record of.
const REQUIRED = ['app', 'bundleId', 'version', 'platform'];
// This repository's own file also carries what the version job reads from it with
// --github-env. Another app's file records whatever its release plan recorded, and
// a field it leaves out is not a claim about Apple.
const REQUIRED_OWN = ['appId', 'build', 'state', 'listingDoc'];

function checkRecord() {
  const problems = [];
  for (const key of [...REQUIRED, ...(OWN_STORE ? REQUIRED_OWN : [])]) {
    if (store[key] === undefined || store[key] === null || store[key] === '') {
      problems.push(`${STORE_LABEL} is missing "${key}"`);
    }
  }
  if (store.platform && store.platform !== 'IOS') {
    problems.push(`${STORE_LABEL} says platform ${store.platform}; this job reads the IOS version list`);
  }
  if (store.version && !/^\d+(\.\d+){0,2}$/.test(String(store.version))) {
    problems.push(`${STORE_LABEL} version "${store.version}" is not a version string like 1.1 or 1.0.0`);
  }
  if (store.build && !/^\d+$/.test(String(store.build))) {
    problems.push(`${STORE_LABEL} build "${store.build}" is not a build number`);
  }
  if (store.state && !STATES.includes(store.state)) {
    problems.push(`${STORE_LABEL} state "${store.state}" is not an App Store version state (${STATES.join(', ')})`);
  }
  if (store.notes !== undefined && typeof store.notes !== 'string') {
    problems.push(`${STORE_LABEL} "notes" must be a string`);
  }
  for (const [key, max] of Object.entries(LIMITS)) {
    if (typeof store[key] === 'string' && store[key].length > max) {
      problems.push(`${STORE_LABEL} ${key} is ${store[key].length} characters; App Store Connect allows ${max}`);
    }
  }
  // Apple takes the keywords as a comma-separated list with no spaces at all, so
  // "coin, silver" fails the upload even though it reads the same. The length
  // limit above does not catch it: a spaced list can still fit in 100 characters.
  if (typeof store.keywords === 'string' && /\s/.test(store.keywords)) {
    problems.push(
      `${STORE_LABEL} keywords hold whitespace; App Store Connect wants them comma ` +
        'separated with no spaces'
    );
  }
  // The same limits apply to the Pro subscriptions' copy, which --handoff prints
  // for a paste: copy Apple will not take has to fail here, before the paste, and
  // not at the last step of a submission.
  if (store.subscriptions !== undefined && !Array.isArray(store.subscriptions)) {
    problems.push('store.json "subscriptions" must be an array of product copy');
  } else {
    for (const [i, product] of (store.subscriptions || []).entries()) {
      const id = product?.productId || `subscriptions[${i}]`;
      for (const [key, max] of Object.entries(SUBSCRIPTION_LIMITS)) {
        const copy = product?.[key];
        if (typeof copy === 'string' && copy.length > max) {
          problems.push(
            `${STORE_LABEL}'s ${id} ${key} is ${copy.length} characters; ` +
              `App Store Connect allows ${max}`
          );
        }
      }
    }
  }
  return problems;
}

// -------------------------------------------------------------- listing doc

const BEGIN_PREFIX = '<!-- store-state:begin';
const END_MARK = '<!-- store-state:end -->';
const BLOCK_HEADER =
  `${BEGIN_PREFIX} — generated from store.json; edit that file, then run the ` +
  'store-state script with --write -->';

/** The block a listing document carries so a reader sees exactly what store.json says. */
function renderBlock(s) {
  const rows = [
    '| What App Store Connect holds | Value |',
    '| --- | --- |',
    `| App | \`${s.app}\` — app id \`${s.appId}\`, bundle \`${s.bundleId}\` |`,
    `| Version | \`${s.version}\` |`,
    `| Build | \`${s.build}\` |`,
    `| State | \`${s.state}\` |`,
    s.versionId ? `| Version id | \`${s.versionId}\` |` : null,
    `| Released | ${s.releasedAt || 'not recorded'} |`,
    typeof s.whatsNew === 'string' ? `| What's New | ${s.whatsNew.length} characters |` : null,
  ].filter(Boolean);
  return [BLOCK_HEADER, ...rows, END_MARK].join('\n');
}

function listingPath() {
  return resolve(ROOT, store.listingDoc);
}

function readListing() {
  const path = listingPath();
  if (!existsSync(path)) die(`store.json points at ${store.listingDoc}, which is not in the checkout`);
  return { path, body: readFileSync(path, 'utf8') };
}

/**
 * The listing is either a Markdown document carrying the generated block, or a
 * JSON copy of the store metadata. Both have to agree with store.json on the
 * version, and on the What's New copy where they hold one.
 */
function checkListing() {
  const problems = [];
  // Another app's listing document lives in that app's repository (zapit's
  // mobile/APP-STORE-LISTING.md, coursemate-ios's docs/APP-STORE-LISTING.md), so
  // this checkout holds no block to compare: tests/listing-copy.test.mjs is what
  // holds that copy to this file.
  if (!store.listingDoc) {
    if (store.listing?.repo) {
      say(
        `${STORE_LABEL}: the listing is ${store.listing.repo}'s ${store.listing.path}, ` +
          'held to this file by tests/listing-copy.test.mjs rather than by a block here'
      );
      return problems;
    }
    problems.push(`${STORE_LABEL} names no listingDoc, so its listing copy cannot be compared`);
    return problems;
  }
  const { path, body } = readListing();

  if (path.endsWith('.json')) {
    let listing;
    try {
      listing = JSON.parse(body);
    } catch (err) {
      return [`${store.listingDoc} is not valid JSON: ${err.message}`];
    }
    for (const key of ['version', ...COPY_FIELDS.map((field) => field.key)]) {
      if (listing[key] === undefined || store[key] === undefined) continue;
      if (String(listing[key]) !== String(store[key])) {
        problems.push(`${store.listingDoc} has ${key} "${listing[key]}"; store.json says "${store[key]}"`);
      }
    }
    if (listing.appId !== undefined && String(listing.appId) !== String(store.appId)) {
      problems.push(`${store.listingDoc} is for app ${listing.appId}; store.json says ${store.appId}`);
    }
    return problems;
  }

  if (store.listingBlock === false) return problems;

  for (const { key, name, heading } of COPY_FIELDS) {
    if (typeof store[key] !== 'string') continue;
    const copy = listingCopy(body, heading);
    if (copy === null) {
      problems.push(
        `${store.listingDoc} has no fenced ${name} block under a "## ${name}" heading; ` +
          'the copy store.json holds is not in the listing'
      );
    } else if (!sameCopy(copy, store[key])) {
      problems.push(
        `${store.listingDoc} ${name} copy differs from store.json ${key} ` +
          `(${copy.trim().length} vs ${store[key].trim().length} characters); copy ` +
          `store.json's wording into the block under "## ${name}"`
      );
    }
  }

  const start = body.indexOf(BEGIN_PREFIX);
  const end = body.indexOf(END_MARK);
  if (start < 0 || end < start) {
    problems.push(
      `${store.listingDoc} has no generated store-state block; add one between ` +
        `"${BEGIN_PREFIX} … -->" and "${END_MARK}", then run this script with --write`
    );
    return problems;
  }
  const found = body.slice(start, end + END_MARK.length);
  const expected = renderBlock(store);
  if (found !== expected) {
    problems.push(
      `${store.listingDoc} disagrees with store.json; run \`node ${scriptPath()} --write\` to regenerate the block`
    );
  }
  return problems;
}

function scriptPath() {
  return fileURLToPath(import.meta.url).slice(ROOT.length + 1);
}

/** App Store Connect's limits for a subscription's localized copy: the display
 *  name the paywall shows and the description beside it. */
const SUBSCRIPTION_LIMITS = { displayName: 45, description: 55 };

/** App Store Connect's character limits for each copy field. */
const LIMITS = {
  whatsNew: 4000,
  description: 4000,
  subtitle: 30,
  promotionalText: 170,
  keywords: 100,
};

/** The copy fields the listing repeats for a reader, each compared with the same
 *  key in store.json. What's New is written by `asc-version.mjs`; Description,
 *  the subtitle, the promotional text and the keywords are pasted into the app's
 *  metadata. Each has to hold store.json's words, not merely its length. */
const COPY_FIELDS = [
  { key: 'whatsNew', name: "What's New", heading: /^##\s+What's New\b.*$/m },
  { key: 'description', name: 'Description', heading: /^##\s+Description\b.*$/m },
  { key: 'subtitle', name: 'Subtitle', heading: /^##\s+Subtitle\b.*$/m },
  { key: 'promotionalText', name: 'Promotional text', heading: /^##\s+Promotional text\b.*$/m },
  { key: 'keywords', name: 'Keywords', heading: /^##\s+Keywords\b.*$/m },
];

/** The copy inside the fenced block under the given heading, or null when the
 *  document carries none. */
function listingCopy(body, headingPattern) {
  const heading = body.match(headingPattern);
  if (!heading) return null;
  const rest = body.slice(heading.index + heading[0].length);
  // Stay inside this section: the document has other fenced blocks (the privacy
  // policy, the review notes), and one of those is not this copy.
  const next = rest.search(/^##\s+/m);
  const section = next < 0 ? rest : rest.slice(0, next);
  const open = section.indexOf('```');
  if (open < 0) return null;
  const afterFence = section.indexOf('\n', open + 3);
  const close = section.indexOf('```', open + 3);
  if (afterFence < 0 || close < 0 || afterFence > close) return null;
  return section.slice(afterFence + 1, close);
}

/** Compare wording, not line endings or trailing blank lines. */
function sameCopy(a, b) {
  return a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim();
}

function writeListingBlock() {
  const path = listingPath();
  if (path.endsWith('.json') || store.listingBlock === false) {
    die(`${store.listingDoc} has no generated block to write; only the JSON checks apply`);
  }
  if (!existsSync(path)) die(`store.json points at ${store.listingDoc}, which is not in the checkout`);
  const body = readFileSync(path, 'utf8');
  const start = body.indexOf(BEGIN_PREFIX);
  const end = body.indexOf(END_MARK);
  if (start < 0 || end < start) die(`${store.listingDoc} has no store-state block markers to replace`);
  const next = body.slice(0, start) + renderBlock(store) + body.slice(end + END_MARK.length);
  if (next === body) {
    say(`${store.listingDoc} already matches store.json; nothing written`);
    return;
  }
  writeFileSync(path, next);
  say(`${store.listingDoc} regenerated from store.json`);
}

// ------------------------------------------------------- live, read-only

const keyId = (process.env.ASC_KEY_ID || '').trim();
const issuer = (process.env.ASC_ISSUER_ID || '').trim();
const pem = (process.env.ASC_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();

let token = null;
function bearer() {
  if (token) return token;
  const key = createPrivateKey({ key: pem, format: 'pem' });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  const body = b64({ iss: issuer, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url'
  );
  token = `${head}.${body}.${sig}`;
  return token;
}

/** GET only. There is no write path in this file, by design. */
async function get(path) {
  const res = await fetch(`${API}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${bearer()}`, 'Content-Type': 'application/json' },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    die(`GET ${path} -> ${res.status} ${typeof body === 'string' ? body : JSON.stringify(body?.errors ?? body)}`);
  }
  return body;
}

/** The app to compare: the id the file gives, or the one Apple holds for its bundle
 *  id — another app's file carries no appId, exactly as the release job expects.
 *  Null means Apple holds no such app, which is a finding, not a crash. */
async function resolveApp() {
  if (store.appId) return String(store.appId);
  const bundle = String(store.bundleId || '').trim();
  if (!bundle) return null;
  const found = await get(
    `/v1/apps?filter[bundleId]=${encodeURIComponent(bundle)}&fields[apps]=bundleId&limit=5`
  );
  return (found?.data || [])[0]?.id || null;
}

/** Where App Store Connect keeps each copy field: the subtitle is set on the app
 *  information, the other four on the version's localization. */
const VERSION_COPY = ['description', 'promotionalText', 'whatsNew', 'keywords'];
const APP_INFO_COPY = ['subtitle'];

/** Compare one copy field Apple holds with store.json's, naming where Apple keeps
 *  it so the message points at the field to paste into. */
/**
 * The Pro product ids, read from the shared config: that file is what the app asks
 * StoreKit for and what the Worker verifies, so it is the one place they may be
 * spelled. Renaming a constant there without a subscription at Apple fails here.
 */
function proProductIds() {
  const path = join(ROOT, 'src/shared/config.ts');
  if (!existsSync(path)) return [];
  return [...readFileSync(path, 'utf8').matchAll(/export const PRO_[A-Z]+_PRODUCT = '([^']+)'/g)].map(
    (found) => found[1]
  );
}

/**
 * Compare one piece of a subscription's localized copy with the same field in
 * store.json's `subscriptions` entry for that product. The wording is what the
 * paywall sells, so a reworded display name at the same length is still a
 * different promise from the one the repository records.
 */
function reportSubscriptionCopy(problems, id, where, field, held, wanted) {
  if (typeof wanted !== 'string') return;
  if (!sameCopy(held, wanted)) {
    problems.push(
      `subscription ${id}'s ${where} ${field} differs from store.json's ` +
        `(${held.trim().length} vs ${wanted.trim().length} characters); paste ` +
        "store.json's subscriptions wording into it"
    );
  }
}

/**
 * The two subscriptions 1.2 submits. Each has to be in the group's subscription
 * list with a state Apple will accept in a submission, and each needs localized
 * copy: the display name and description are what the paywall and the App Store
 * show, so Apple rejects the metadata when either is missing or too long, and the
 * copy is checked against store.json's wording rather than only its length.
 */
async function checkLiveSubscriptions(appId, locale) {
  const problems = [];
  const ids = proProductIds();
  if (!ids.length) {
    problems.push(
      'src/shared/config.ts declares no PRO_*_PRODUCT ids; the Pro subscriptions cannot be checked'
    );
    return problems;
  }
  const groups = await get(
    `/v1/apps/${appId}/subscriptionGroups?include=subscriptions` +
      '&fields[subscriptionGroups]=referenceName&fields[subscriptions]=name,productId,state' +
      '&limit=50&limit[subscriptions]=50'
  );
  const held = new Map(
    (groups?.included || [])
      .filter((row) => row.type === 'subscriptions')
      .map((row) => [row.attributes?.productId, row])
  );

  const subscriptions = Array.isArray(store.subscriptions) ? store.subscriptions : [];

  for (const id of ids) {
    const product = held.get(id);
    if (!product) {
      problems.push(
        `App Store Connect has no subscription ${id}; 1.2's paywall would ship with nothing to buy`
      );
      continue;
    }
    const wanted = subscriptions.find((row) => row.productId === id);
    if (!wanted) {
      problems.push(
        `store.json's subscriptions has no ${id}; there is no recorded copy to compare ` +
          "App Store Connect's with"
      );
    }
    if (product.attributes.state !== 'READY_TO_SUBMIT') {
      problems.push(
        `subscription ${id} is ${product.attributes.state}; 1.2 has to submit it, so it has ` +
          'to be READY_TO_SUBMIT'
      );
    }
    const localizations = await get(
      `/v1/subscriptions/${product.id}/subscriptionLocalizations` +
        '?fields[subscriptionLocalizations]=locale,name,description&limit=50'
    );
    const row = (localizations?.data || []).find((row) => row.attributes?.locale === locale);
    if (!row) {
      problems.push(
        `subscription ${id} has no ${locale} localization; App Store Connect needs a display ` +
          'name and description for it'
      );
      continue;
    }
    const name = (row.attributes.name || '').trim();
    const description = (row.attributes.description || '').trim();
    // One failure per field: a copy that is missing or over its limit is
    // reported as that, and only a copy Apple will accept is compared by wording.
    if (!name) {
      problems.push(`subscription ${id} has no ${locale} display name`);
    } else if (name.length > SUBSCRIPTION_LIMITS.displayName) {
      problems.push(
        `subscription ${id}'s ${locale} display name is ${name.length} characters; ` +
          `App Store Connect allows ${SUBSCRIPTION_LIMITS.displayName}`
      );
    } else if (wanted) {
      reportSubscriptionCopy(problems, id, locale, 'display name', name, wanted.displayName);
    }
    if (!description) {
      problems.push(`subscription ${id} has no ${locale} description`);
    } else if (description.length > SUBSCRIPTION_LIMITS.description) {
      problems.push(
        `subscription ${id}'s ${locale} description is ${description.length} characters; ` +
          `App Store Connect allows ${SUBSCRIPTION_LIMITS.description}`
      );
    } else if (wanted) {
      reportSubscriptionCopy(problems, id, locale, 'description', description, wanted.description);
    }
  }
  return problems;
}

function reportCopy(problems, key, held, where) {
  if (typeof store[key] !== 'string') return;
  if (typeof held !== 'string' || held.trim() === '') {
    problems.push(
      `App Store Connect has no ${where} ${key}; store.json's ${key} is not in the live listing`
    );
    return;
  }
  if (!sameCopy(held, store[key])) {
    problems.push(
      `App Store Connect's ${where} ${key} differs from store.json ${key} ` +
        `(${held.trim().length} vs ${store[key].trim().length} characters); paste ` +
        `store.json's wording into it`
    );
  }
}

/**
 * Read back the copy Apple serves for this version. A localization that does not
 * exist yet, or a field left empty, is a mismatch rather than a pass: the copy in
 * store.json is not live until it has been pasted in.
 */
async function checkLiveCopy(appId, versionId) {
  const problems = [];
  const locale = store.locale || 'en-US';
  const localizations = await get(
    `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations` +
      `?fields[appStoreVersionLocalizations]=locale,${VERSION_COPY.join(',')}&limit=50`
  );
  const row = (localizations?.data || []).find((row) => row.attributes?.locale === locale);
  if (!row) {
    problems.push(
      `App Store Connect has no ${locale} localization for ${store.version}; ` +
        "store.json's copy is not in the live listing"
    );
  } else {
    for (const key of VERSION_COPY) reportCopy(problems, key, row.attributes[key], `${locale} version`);
  }

  const infos = await get(
    `/v1/apps/${appId}/appInfos?include=appInfoLocalizations` +
      `&fields[appInfoLocalizations]=locale,${APP_INFO_COPY.join(',')}&limit=10`
  );
  const info = (infos?.included || []).find(
    (row) => row.type === 'appInfoLocalizations' && row.attributes?.locale === locale
  );
  if (!info) {
    problems.push(
      `App Store Connect has no ${locale} app information; ` +
        "store.json's subtitle is not in the live listing"
    );
  } else {
    for (const key of APP_INFO_COPY) reportCopy(problems, key, info.attributes[key], `${locale} app information`);
  }
  return problems;
}

async function checkLive() {
  if (!keyId || !issuer || !pem) {
    die('ASC_KEY_ID, ASC_ISSUER_ID and ASC_PRIVATE_KEY are all needed to read App Store Connect');
  }
  const problems = [];
  const appId = await resolveApp();
  if (!appId) {
    problems.push(
      `App Store Connect holds no app for ${STORE_LABEL}'s bundle id ${store.bundleId}`
    );
    return problems;
  }
  const list = await get(
    `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS` +
      '&fields[appStoreVersions]=versionString,appStoreState&limit=50'
  );
  const versions = list?.data || [];
  say(`Apple holds ${versions.length} IOS version(s) of app ${store.appId}`);

  const mine = versions.find((v) => v.attributes.versionString === String(store.version));
  if (!mine) {
    const held = versions.map((v) => `${v.attributes.versionString} (${v.attributes.appStoreState})`).join(', ');
    problems.push(`Apple has no ${store.version}; it holds ${held || 'nothing'}`);
  } else {
    const detail = await get(
      `/v1/appStoreVersions/${mine.id}?include=build` +
        '&fields[appStoreVersions]=versionString,appStoreState&fields[builds]=version,processingState'
    );
    const state = detail.data.attributes.appStoreState;
    const build = detail.included?.find((i) => i.type === 'builds')?.attributes.version ?? 'none';
    say(`read back ${store.version} (${mine.id}): ${state}, build ${build}`);
    // Only a field the file records is compared: another app's file may not have
    // reached a build or a state yet, and a field it leaves out claims nothing.
    if (store.state && state !== store.state) {
      problems.push(`${STORE_LABEL} says ${store.version} is ${store.state}; Apple says ${state}`);
    }
    if (store.build && build !== String(store.build)) {
      problems.push(
        `${STORE_LABEL} says ${store.version} is on build ${store.build}; Apple has build ${build} attached`
      );
    }
    if (store.versionId && mine.id !== store.versionId) {
      problems.push(
        `${STORE_LABEL} pins version id ${store.versionId}; Apple has ${mine.id} for ${store.version}`
      );
    }
    if (OWN_STORE) {
      problems.push(...(await checkLiveCopy(appId, mine.id)));
    } else {
      say(
        `${STORE_LABEL} records a version, so its version record is compared; its ` +
          'listing copy is held to it by tests/listing-copy.test.mjs'
      );
    }
  }

  if (Array.isArray(store.subscriptions)) {
    problems.push(...(await checkLiveSubscriptions(appId, store.locale || 'en-US')));
  } else {
    say(`${STORE_LABEL} records no subscriptions, so there are none to compare`);
  }

  const newest = [...versions].sort((a, b) =>
    newer(a.attributes.versionString, b.attributes.versionString)
  ).pop();
  if (newest && newer(newest.attributes.versionString, store.version) > 0) {
    problems.push(
      `Apple holds a newer version, ${newest.attributes.versionString} ` +
        `(${newest.attributes.appStoreState}); store.json still says ${store.version}`
    );
  }
  return problems;
}

// ------------------------------------------------------------------ handoff

/** Each copy field with the App Store Connect place it is typed into, in the
 *  order that page shows it: the subtitle sits on the app information, the other
 *  four on the version page. */
const HANDOFF_FIELDS = [
  { key: 'subtitle', where: 'App Information → Subtitle' },
  { key: 'promotionalText', where: 'Version page → Promotional Text' },
  { key: 'description', where: 'Version page → Description' },
  { key: 'keywords', where: 'Version page → Keywords' },
  { key: 'whatsNew', where: 'Version page → What\'s New in This Version' },
];

/** The two pieces of copy each Pro subscription needs, keyed in store.json's
 *  `subscriptions` entries by product id. */
const HANDOFF_SUBSCRIPTION_FIELDS = [
  { key: 'displayName', where: 'Display Name', max: SUBSCRIPTION_LIMITS.displayName },
  { key: 'description', where: 'Description', max: SUBSCRIPTION_LIMITS.description },
];

/**
 * The copy, ready to paste: one block per field, unmodified, with the character
 * count against App Store Connect's limit. Fenced as text so nothing re-wraps or
 * reformats the words on the way through.
 */
function renderHandoff() {
  const lines = [
    `# App Store Connect hand-off — ${store.app} ${store.version}`,
    '',
    `App id \`${store.appId}\`, bundle \`${store.bundleId}\`, build ` +
      `\`${store.build ?? 'not recorded yet'}\`, state \`${store.state ?? 'not recorded yet'}\`.`,
    '',
    'Paste each block exactly as it stands, line breaks included. The count is',
    "characters against App Store Connect's limit for that field.",
  ];
  for (const { key, where } of HANDOFF_FIELDS) {
    const copy = store[key];
    lines.push('');
    if (typeof copy !== 'string') {
      lines.push(`## ${where} — not in store.json`, '', `store.json holds no "${key}".`);
      continue;
    }
    lines.push(`## ${where} — ${copy.length} / ${LIMITS[key]} characters`, '', '```text', copy, '```');
  }
  const subscriptions = Array.isArray(store.subscriptions) ? store.subscriptions : [];
  const ids = proProductIds();
  if (!ids.length) {
    lines.push('', '## Subscriptions', '', 'src/shared/config.ts declares no PRO_*_PRODUCT ids.');
  }
  for (const id of ids) {
    const product = subscriptions.find((row) => row.productId === id);
    lines.push('', `## Subscription ${id}`);
    if (!product) {
      lines.push(
        '',
        `store.json's "subscriptions" holds no ${id}; add its display name and description there.`
      );
      continue;
    }
    for (const { key, where, max } of HANDOFF_SUBSCRIPTION_FIELDS) {
      const copy = product[key];
      lines.push('');
      if (typeof copy !== 'string') {
        lines.push(`### ${where} — not in store.json`, '', `the ${id} entry holds no "${key}".`);
        continue;
      }
      lines.push(`### ${where} — ${copy.length} / ${max} characters`, '', '```text', copy, '```');
    }
  }
  lines.push(
    '',
    '## Typed by hand, not from store.json',
    '',
    '- Review notes and the sandbox Apple ID: docs/premium.md, "Before you archive 1.2".',
    '- Privacy answers gain one row: Purchases → Purchase History.',
    '- Both Pro products must show as Ready to Submit and be attached to 1.2.',
    ''
  );
  return lines.join('\n');
}

// -------------------------------------------------------------------- main

function summary(lines) {
  const text = `${lines.join('\n')}\n`;
  if (SUMMARY) writeFileSync(SUMMARY, text, { flag: 'a' });
  writeSync(1, text);
}

if (PRINT_HANDOFF) {
  // A report, not a check: it prints the copy even while the record is incomplete,
  // because the paste happens before the version record's fields can be filled.
  say(renderHandoff());
  process.exit(0);
}

if (GITHUB_ENV) {
  if (!OWN_STORE) {
    die(`--github-env prints this repository's version job values, which only store.json carries`);
  }
  const lines = checkRecord();
  if (lines.length) die(lines.join('; '));
  process.stdout.write(`APP_ID=${store.appId}\nVERSION_ID=${store.versionId}\nBUILD_NUMBER=${store.build}\n`);
  process.exit(0);
}

if (WRITE) {
  if (!OWN_STORE) die(`--write regenerates this repository's listing block; ${STORE_LABEL} has none`);
  const problems = checkRecord();
  if (problems.length) die(problems.join('; '));
  writeListingBlock();
  process.exit(0);
}

const problems = [...checkRecord(), ...checkListing()];

if (!VERIFY_LIVE) {
  if (problems.length) {
    for (const problem of problems) warn(`::error::${problem}`);
    process.exit(1);
  }
  const against = store.listingDoc ? ` and ${store.listingDoc}` : '';
  say(
    `${STORE_LABEL}${against} ${against ? 'agree' : 'agrees'}: ${store.app} ${store.version} ` +
      `(build ${store.build ?? 'not recorded'}) is ${store.state ?? 'recorded without a state'}`
  );
  process.exit(0);
}

const live = await checkLive();
const all = [...problems, ...live];
summary([
  `# Store state — ${store.app}`,
  '',
  all.length
    ? `${STORE_LABEL} no longer matches what App Store Connect holds for **${store.app}**. Nothing was written; update \`${STORE_LABEL}\` to match.`
    : `${STORE_LABEL} agrees with App Store Connect: **${store.version}** ` +
      `(build ${store.build ?? 'not recorded'}) is \`${store.state ?? 'recorded without a state'}\`.`,
  ...(all.length ? ['', ...all.map((p) => `- ${p}`)] : []),
  '',
]);
for (const problem of all) warn(`::error::${problem}`);
process.exit(all.length ? 1 : 0);

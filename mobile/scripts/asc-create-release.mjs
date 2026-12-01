#!/usr/bin/env node
/**
 * asc-create-release.mjs — creates the App Store Connect records a release needs,
 * and only those: the version record with its store copy, and, when the app sells
 * subscriptions, the products with theirs. It never submits anything for review,
 * never deletes a record, and never replaces a price Apple already holds.
 *
 *   node scripts/asc-create-release.mjs               # create what is missing
 *   node scripts/asc-create-release.mjs --plan        # say what it would do, write nothing
 *   node scripts/asc-create-release.mjs --diff-copy   # print the copy a write would replace
 *   node scripts/asc-create-release.mjs --summary f   # append the report to a step summary
 *   node scripts/asc-create-release.mjs --store ../zapit/store.json
 *
 * `--store` points it at another app's store file, so one script serves the whole
 * estate instead of one copy per app: the file names the app, its version and its
 * copy, and an app with no `subscriptions` array simply has no products to make.
 *
 * A store file for an app App Store Connect does not hold yet carries no `appId`:
 * the identifier can be reserved (asc-register-bundle.mjs, which the release job
 * runs first), but the app record is a portal step, because `POST /v1/apps` does not
 * exist. The record is found from the file's `bundleId` (`GET /v1/apps?filter[bundleId]=`),
 * so the portal click is the last step: no id has to be pasted back into the file.
 * Until that click happens `--plan` reports what it would create and stops, and a
 * write run names the one step that unblocks it.
 *
 * `supportUrl` and `marketingUrl` in the store file are used on a localization that
 * has to be created; without them they are inherited from the version Apple sells
 * today, which is where they already are on every app that has shipped.
 *
 * The file's `app` is the App Store name, and it is written where Apple keeps it:
 * the app information's `en-US` localization (`appInfoLocalizations.name`), not the
 * `apps` resource, whose name is a copy. That field is editable only while the app
 * information is, so a rename on a live app waits for its next version and is
 * reported as `differs` rather than forced.
 *
 * Environment: ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY (the same key the
 * TestFlight and store-state jobs use), and optionally VERSION_STRING to act on a
 * version other than the store file's.
 *
 * Idempotent by construction: every record is looked up before it is created, a
 * record that already holds the wanted values is reported unchanged, and a rerun
 * after a partial failure resumes where the last one stopped instead of creating
 * a second version, group, product, localization or price. Each of the things it
 * writes is reported as one line — created, updated, unchanged, or would-create
 * under --plan — and the run fails on a record Apple holds with different values,
 * because fixing that is a decision (a reworded listing, a different price) and
 * not something this script should make on its own.
 *
 * A subscription also has to have a localized subscription group and a review
 * screenshot, or Apple keeps it in MISSING_METADATA however complete its own name,
 * price and availability are. The group's display name is written here (the
 * resource is deprecated, so a refusal is reported as the UI step it costs); the
 * screenshot is only reported, because it has to be captured from a sandbox
 * account that owns the product.
 *
 * What it deliberately leaves to App Store Connect:
 *   - the review screenshot each product needs;
 *   - the app's privacy answers and the App Review notes;
 *   - submitting the version. asc-version.mjs attaches a build and writes What's
 *     New; sending 1.2 to review stays a deliberate act in App Store Connect.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NAME_LIMIT } from './app-store.mjs';

const API = 'https://api.appstoreconnect.apple.com';
const HERE = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
/** `--diff-copy` prints what a write would replace, so it is read-only too: the
 *  dry-run flag follows it rather than being asked for twice. */
const DIFF_COPY = argv.includes('--diff-copy');
const DRY = argv.includes('--plan') || DIFF_COPY;
const summaryAt = argv.indexOf('--summary');
const SUMMARY = summaryAt >= 0 ? argv[summaryAt + 1] : null;
const storeAt = argv.indexOf('--store');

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

const ROOT = repoRoot();
// Another app's store file, so this one script can serve every app in the estate.
const STORE_PATH = storeAt >= 0 ? resolve(ROOT, argv[storeAt + 1]) : join(ROOT, 'store.json');
if (!existsSync(STORE_PATH)) die(`${STORE_PATH} does not exist`);
const STORE = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
/** The store file as the report names it: a path from the checkout root, so a
 *  message about zapit/store.json does not read as a path on the machine that ran
 *  the job. */
const STORE_LABEL = relative(ROOT, STORE_PATH) || STORE_PATH;
/** True when this is the app this repository builds: only then does its shared
 *  config describe the products the store file should record. */
const OWN_STORE = STORE_PATH === join(ROOT, 'store.json');

const keyId = (process.env.ASC_KEY_ID || '').trim();
const issuer = (process.env.ASC_ISSUER_ID || '').trim();
const pem = (process.env.ASC_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();

for (const [name, value] of [
  ['ASC_KEY_ID', keyId],
  ['ASC_ISSUER_ID', issuer],
  ['ASC_PRIVATE_KEY', pem],
]) {
  if (!value) die(`${name} is not set; this job needs the App Store Connect key`);
}

/** The app record's id: the store file's when it names one, otherwise resolved
 *  from `bundleId` before anything is written (see "the app record itself"). */
let APP = String(STORE.appId || '').trim();
const BUNDLE = String(STORE.bundleId || '').trim();
const VERSION = (process.env.VERSION_STRING || '').trim() || String(STORE.version || '').trim();
const LOCALE = 'en-US';
const PLATFORM = 'IOS';

if (!VERSION) die(`${STORE_LABEL} has no version, and VERSION_STRING was not given`);

/** App Store Connect's limits for a subscription's localized copy. */
const SUBSCRIPTION_LIMITS = { displayName: 45, description: 55 };

/** The premium decision docs/premium.md records: the internal reference name, the
 *  duration and the US starting price for each product id. The localized copy and
 *  the product ids come from store.json and src/shared/config.ts; these three are
 *  a business choice App Store Connect cannot tell us, and the table there is
 *  where they were made. */
const TERMS = {
  'us.inotel.mintmark.pro.monthly': {
    referenceName: 'Mintmark Pro Monthly',
    period: 'ONE_MONTH',
    groupLevel: 1,
    usPrice: '3.99',
  },
  'us.inotel.mintmark.pro.yearly': {
    referenceName: 'Mintmark Pro Yearly',
    period: 'ONE_YEAR',
    groupLevel: 2,
    usPrice: '24.99',
  },
};

/** The group's internal reference name. A store file can name it; otherwise it is
 *  the app's own name, which is how the estate's groups are named. */
const GROUP_REFERENCE = String(STORE.subscriptionGroup || '').trim() || `${String(STORE.app || 'Subscriptions').trim()} Pro`;

/** The states a version can still be edited in. Outside these, Apple holds the
 *  record and a copy write is refused, so the run reports the difference instead
 *  of pretending to have fixed it. */
const EDITABLE_STATES = [
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_SUBMISSION',
  'UNRESOLVED_ISSUES',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
];

// ------------------------------------------------------------- the report

const actions = [];
const failures = [];
const nextSteps = [];

/** One line per record this run looked at or wrote. `result` is the verb the
 *  report reads with: created, updated, unchanged, found, would-create,
 *  would-update, note, or differs (the only one that fails the run). */
function record(area, what, result, detail = '') {
  actions.push({ area, what, result, detail });
  console.log(`${result.toUpperCase().padEnd(12)} ${area}: ${what}${detail ? ` — ${detail}` : ''}`);
  if (result === 'differs') failures.push(`${area}: ${what}${detail ? ` — ${detail}` : ''}`);
}

function die(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

/**
 * What a write would replace, word for word: the copy App Store Connect holds now
 * and the store file's, one fenced block each. Printed by `--diff-copy`, which
 * never writes — the point is to read the copy that is about to disappear before
 * it does. Lengths are in the headings because App Store Connect rejects a field
 * over its limit, and a rewrite that shrank a description is worth noticing.
 */
function printCopyDiff(changed, existing) {
  const lines = ['', `## What a write would replace — ${LOCALE} localization, ${STORE_LABEL}`];
  for (const [field, value] of changed) {
    const held = String(existing.attributes?.[field] ?? '').trim();
    lines.push('');
    lines.push(`### ${field} — App Store Connect holds ${held.length}, the store file has ${value.trim().length}`);
    for (const [label, text] of [
      ['App Store Connect now', held || '(empty)'],
      [STORE_LABEL, value.trim()],
    ]) {
      lines.push('', `--- ${label}`, '```', text, '```');
    }
  }
  console.log(lines.join('\n'));
}

/** Compare wording, not line endings or trailing blank lines. */
function sameCopy(a, b) {
  return String(a ?? '').replace(/\r\n/g, '\n').trim() === String(b ?? '').replace(/\r\n/g, '\n').trim();
}

/** Every run ends here: what it decided, the one thing to do next, and the step
 *  summary. A run that wrote nothing still reports the same way, so the job's page
 *  reads the same whether the records are missing or already correct. */
function finish() {
  console.log('');
  for (const step of nextSteps) console.log(`next: ${step}`);

  const counts = {};
  for (const action of actions) counts[action.result] = (counts[action.result] || 0) + 1;
  const counted = Object.entries(counts)
    .map(([result, n]) => `${n} ${result}`)
    .join(', ');
  console.log(`::notice::${DRY ? 'plan only, nothing written' : 'App Store Connect records'} — ${counted}`);

  if (SUMMARY) {
    const lines = [
      `# App Store Connect records — ${STORE.app || APP} ${VERSION}`,
      '',
      DRY ? 'Plan only: nothing was written.' : 'What this run looked at and wrote:',
      '',
      '| Area | Record | Result | Detail |',
      '| --- | --- | --- | --- |',
      ...actions.map((a) => `| ${a.area} | \`${a.what}\` | ${a.result} | ${a.detail || ''} |`),
      '',
      ...nextSteps.map((step) => `- ${step}`),
      '',
    ];
    appendFileSync(SUMMARY, `${lines.join('\n')}\n`);
  }

  if (failures.length) {
    for (const failure of failures) console.error(`::error::${failure}`);
    process.exit(1);
  }
}

// ------------------------------------------------------- App Store Connect

const key = createPrivateKey({ key: pem, format: 'pem' });
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

let token = null;
function bearer() {
  if (token) return token;
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  const body = b64({ iss: issuer, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  // JOSE wants the raw r||s pair; node's default DER encoding is rejected by Apple.
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url'
  );
  token = `${head}.${body}.${sig}`;
  return token;
}

async function call(path, init = {}) {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearer()}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    console.error(`::error::${init.method || 'GET'} ${path} -> ${res.status}`);
    console.error(typeof body === 'string' ? body : JSON.stringify(body?.errors ?? body, null, 2));
    process.exit(1);
  }
  return body;
}

/** One request that reports Apple's answer instead of exiting on it, for the
 *  calls whose failure has a UI workaround worth naming. */
async function callSafe(path, init = {}) {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearer()}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

/** Every page of a list endpoint, with the side-loaded resources kept on
 *  `included`: a price row names its price point by id, and only `included`
 *  carries what that point charges. */
async function getAll(path) {
  const rows = [];
  const included = [];
  let body = await call(path);
  rows.push(...(body?.data || []));
  included.push(...(body?.included || []));
  let next = body?.links?.next;
  while (next) {
    body = await call(next);
    rows.push(...(body?.data || []));
    included.push(...(body?.included || []));
    next = body?.links?.next;
  }
  rows.included = included;
  return rows;
}

// ------------------------------------------------------- the app record itself

/**
 * The app record, when the store file does not name it. `appId` is optional on
 * purpose: the record is created by a person in App Store Connect — `POST /v1/apps`
 * does not exist — and the one thing an app does have before that click is its
 * identifier, so the record is looked up by `bundleId`. That is what makes the
 * portal step the last one: the next run finds the app, and nobody has to read an
 * id off the portal and paste it into a file.
 *
 * No record yet is not an error: a plan says what it would create once the record
 * exists, and a write run names the one step that unblocks it rather than failing
 * halfway through a version it cannot point at an app.
 */
if (!APP) {
  if (!BUNDLE) {
    die(`${STORE_LABEL} has neither an appId nor a bundleId, so there is no app record to look for`);
  }
  const candidates = await getAll(
    `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE)}&fields[apps]=name,bundleId,sku&limit=10`
  );
  if (candidates.length > 1) {
    die(
      `App Store Connect holds ${candidates.length} apps for ${BUNDLE} ` +
        `(${candidates.map((row) => `${row.id} "${row.attributes?.name ?? ''}"`).join(', ')}); ` +
        `name the one to release in ${STORE_LABEL} as "appId"`
    );
  }
  if (candidates.length === 1) {
    APP = candidates[0].id;
    const name = candidates[0].attributes?.name;
    record(
      'app',
      BUNDLE,
      'found',
      `${APP}${name ? ` "${name}"` : ''} by bundle id — ${STORE_LABEL} carries no appId, ` +
        'and one is not needed'
    );
  } else {
    if (!DRY) {
      die(
        `App Store Connect holds no app record for ${BUNDLE}, so there is nothing to create ${VERSION} under: ` +
          `create it there (My Apps → + → New App, an Account Holder or Admin role) and rerun — ` +
          `this job finds the app by its bundle id, so there is no "appId" to paste into ${STORE_LABEL}`
      );
    }
    record(
      'app',
      BUNDLE,
      'note',
      'App Store Connect holds no app record for it (My Apps → + → New App, Account Holder or ' +
        'Admin), so nothing can be created under it yet'
    );
    record('version', VERSION, 'would-create', `platform ${PLATFORM}, release AFTER_APPROVAL`);
    record('version copy', `${LOCALE} localization`, 'would-create', 'follows the version record');
    const planned = Array.isArray(STORE.subscriptions) ? STORE.subscriptions.length : 0;
    record(
      'subscriptions',
      'products',
      'note',
      planned
        ? `${planned} recorded, created with the version once the group exists`
        : 'the store file records none, so there is nothing to create'
    );
    nextSteps.push(
      `Create the app record for ${BUNDLE} in App Store Connect, then rerun without dry_run: ` +
        'this job finds it by its bundle id, so there is no id to paste into the store file.'
    );
    nextSteps.push('Nothing was submitted for review.');
    finish();
    // The rest of the run has no app to act under; finish() exits when a record differs.
    process.exit(0);
  }
}

// ---------------------------------------------------------------- the version

const versions = await getAll(
  `/v1/apps/${APP}/appStoreVersions?filter[platform]=${PLATFORM}` +
    `&fields[appStoreVersions]=versionString,appStoreState,releaseType,platform&limit=50`
);

let version = versions.find((row) => row.attributes?.versionString === VERSION) || null;

if (version) {
  record(
    'version',
    VERSION,
    'unchanged',
    `${version.id} is ${version.attributes.appStoreState}`
  );
} else if (DRY) {
  record('version', VERSION, 'would-create', `platform ${PLATFORM}, release AFTER_APPROVAL`);
} else {
  const created = await call('/v1/appStoreVersions', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'appStoreVersions',
        attributes: { platform: PLATFORM, versionString: VERSION, releaseType: 'AFTER_APPROVAL' },
        relationships: { app: { data: { type: 'apps', id: APP } } },
      },
    }),
  });
  version = created.data;
  record(
    'version',
    VERSION,
    'created',
    `${version.id} is ${version.attributes.appStoreState}; it releases after approval`
  );
}

const versionId = version?.id || null;
const versionState = version?.attributes?.appStoreState || null;
// The build Apple has attached to this version, read back below: the store file
// records this, not the newest build in TestFlight.
let attachedBuild = null;
const editable = versionState === null || EDITABLE_STATES.includes(versionState);

if (version && version.attributes.releaseType && version.attributes.releaseType !== 'AFTER_APPROVAL') {
  record(
    'version',
    'release type',
    'differs',
    `Apple has ${version.attributes.releaseType}; this app releases after approval ` +
      '(mobile/STORE-LISTING.md), so change it on the Version page'
  );
}

// ------------------------------------------------- the version's en-US copy

/** What the version localization has to hold. The subtitle is not here: App Store
 *  Connect keeps it on the app information, which 1.1 already set, and store-state
 *  compares it there. */
const VERSION_COPY = ['description', 'keywords', 'promotionalText', 'whatsNew'];

/** The support and marketing URLs a localization cannot be created without. They
 *  are not in store.json because they did not change with 1.2, so they are read
 *  from the localization of the version Apple sells today rather than invented. */
async function liveLocalization() {
  const live =
    versions.find((row) => row.attributes?.appStoreState === 'READY_FOR_SALE') ||
    versions.find((row) => row.id !== versionId) ||
    null;
  if (!live) return null;
  const locs = await getAll(
    `/v1/appStoreVersions/${live.id}/appStoreVersionLocalizations` +
      '?fields[appStoreVersionLocalizations]=locale,supportUrl,marketingUrl&limit=20'
  );
  const loc = locs.find((row) => row.attributes?.locale === LOCALE) || null;
  return loc ? { version: live.attributes.versionString, loc } : null;
}

if (!versionId) {
  record('version copy', `${LOCALE} localization`, 'would-create', 'follows the version record');
} else {
  const localizations = await getAll(
    `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations` +
      '?fields[appStoreVersionLocalizations]=locale,description,keywords,promotionalText,whatsNew,supportUrl&limit=20'
  );
  const existing = localizations.find((row) => row.attributes?.locale === LOCALE) || null;

  if (!existing) {
    const inherited = await liveLocalization();
    // The store file's own URL first — it is part of the listing copy — and only
    // then the one the version Apple already sells was created with.
    const supportFromStore = String(STORE.supportUrl || '').trim();
    const supportUrl = supportFromStore || inherited?.loc.attributes?.supportUrl || '';
    const origin = supportFromStore
      ? `from ${STORE_LABEL}`
      : inherited
        ? `inherited from ${inherited.version}`
        : '';
    if (!supportUrl) {
      record(
        'version copy',
        `${LOCALE} localization`,
        'differs',
        'App Store Connect requires a support URL on a new localization and neither a live ' +
          'version nor the store file carries one; set it on the Version page and rerun'
      );
    } else if (DRY) {
      record(
        'version copy',
        `${LOCALE} localization`,
        'would-create',
        `support URL ${supportUrl} ${origin}`
      );
    } else {
      const attributes = { locale: LOCALE, supportUrl };
      for (const field of VERSION_COPY) {
        if (typeof STORE[field] === 'string' && STORE[field] !== '') attributes[field] = STORE[field];
      }
      const marketingUrl =
        String(STORE.marketingUrl || '').trim() || inherited?.loc.attributes?.marketingUrl || '';
      if (marketingUrl) attributes.marketingUrl = marketingUrl;
      await call(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`, {
        method: 'POST',
        body: JSON.stringify({ data: { type: 'appStoreVersionLocalizations', attributes } }),
      });
      record(
        'version copy',
        `${LOCALE} localization`,
        'created',
        `${Object.keys(attributes).length} fields; support URL ${origin}`
      );
    }
  } else {
    const wanted = {};
    for (const field of VERSION_COPY) {
      if (typeof STORE[field] === 'string' && STORE[field] !== '') wanted[field] = STORE[field];
    }
    const changed = Object.entries(wanted).filter(([field, value]) => !sameCopy(existing.attributes?.[field], value));
    if (!changed.length) {
      record('version copy', `${LOCALE} localization`, 'unchanged', `${Object.keys(wanted).length} fields match store.json`);
    } else if (!editable) {
      record(
        'version copy',
        `${LOCALE} localization`,
        'differs',
        `${changed.map(([field]) => field).join(', ')} ${changed.length === 1 ? 'does' : 'do'} not ` +
          `match store.json and ${versionState} is not editable; paste store.json's copy on the Version page`
      );
    } else if (DRY) {
      record('version copy', `${LOCALE} localization`, 'would-update', changed.map(([field]) => field).join(', '));
      if (DIFF_COPY) printCopyDiff(changed, existing);
    } else {
      const attributes = Object.fromEntries(changed);
      await call(`/v1/appStoreVersionLocalizations/${existing.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          data: { type: 'appStoreVersionLocalizations', id: existing.id, attributes },
        }),
      });
      record('version copy', `${LOCALE} localization`, 'updated', Object.keys(attributes).join(', '));
    }
  }
}

// ---------------------------------------------------------- the app's name

/** The states an app information can still be edited in. Outside them Apple holds
 *  the name and a rename has to ride the next version, which is a decision. */
const APP_INFO_EDITABLE = [
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
];

/**
 * The App Store name, applied where Apple keeps it. `apps.name` is a copy of this
 * field, so patching the app resource would change nothing a customer sees: the
 * name on the listing is `appInfoLocalizations.name`, and it is editable only while
 * that app information is. A record created in the portal can be named anything —
 * CourseMate's is `COURSEMATE Buddy` — so the store file is the name of record and
 * this is what makes it true at Apple.
 */
const NAME = String(STORE.app || '').trim();
if (!NAME) {
  record('app name', LOCALE, 'note', `${STORE_LABEL} names no app, so there is no name to apply`);
} else if (NAME.length > NAME_LIMIT) {
  die(`${STORE_LABEL}'s app "${NAME}" is ${NAME.length} characters; App Store Connect allows ${NAME_LIMIT}`);
} else {
  const infos = await getAll(
    `/v1/apps/${APP}/appInfos?include=appInfoLocalizations` +
      '&fields[appInfos]=state&fields[appInfoLocalizations]=locale,name,subtitle&limit=10'
  );
  const info = infos.find((row) => APP_INFO_EDITABLE.includes(row.attributes?.state)) || infos[0] || null;
  const localization = (infos.included || []).find(
    (row) => row.type === 'appInfoLocalizations' && row.attributes?.locale === LOCALE
  );

  if (!info) {
    record('app name', LOCALE, 'differs', 'App Store Connect returned no app information for the app');
  } else if (!localization) {
    record(
      'app name',
      LOCALE,
      'differs',
      `the ${LOCALE} app information holds no localization, so there is no name to set; add it on the App Information page`
    );
  } else {
    const held = String(localization.attributes?.name ?? '').trim();
    if (held === NAME) {
      record('app name', `${LOCALE} "${held}"`, 'unchanged', 'App Store Connect already names the app this');
    } else if (!APP_INFO_EDITABLE.includes(info.attributes?.state)) {
      record(
        'app name',
        `"${held}" → "${NAME}"`,
        'differs',
        `the app information is ${info.attributes?.state}, so the name cannot be changed until the next version; ` +
          'rename it on the App Information page, or submit a version that carries it'
      );
    } else if (DRY) {
      record('app name', `"${held}" → "${NAME}"`, 'would-update', `${LOCALE} app information`);
    } else {
      const res = await callSafe(`/v1/appInfoLocalizations/${localization.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          data: { type: 'appInfoLocalizations', id: localization.id, attributes: { name: NAME } },
        }),
      });
      if (res.ok) {
        record('app name', `"${held}" → "${NAME}"`, 'updated', `${LOCALE} app information`);
      } else {
        // A name another developer already holds is a decision, not a bug: Apple
        // refuses it with a 409 and a sentence that names the way out, and the run
        // has to say that rather than print the raw error and stop.
        const error = (res.body?.errors || [])[0] || {};
        const duplicate = res.status === 409 || /DUPLICATE/.test(error.code || '');
        record(
          'app name',
          `"${held}" → "${NAME}"`,
          'differs',
          duplicate
            ? `App Store Connect refuses "${NAME}" — the name is already used on a different account ` +
                `(${error.code || res.status}). Choose another App Store name in ${STORE_LABEL} and in the ` +
                'listing document, or file a trademark claim with Apple'
            : `App Store Connect refused the name (${res.status} ${error.code || ''}): ${error.detail || 'no detail'}`
        );
      }
    }
  }
}

// -------------------------------------------------------- the Pro products

/** The product ids the app asks StoreKit for and the Worker verifies. They are
 *  read from the shared config so a renamed constant cannot create a product the
 *  app never offers. */
function configuredProductIds() {
  const path = join(ROOT, 'src/shared/config.ts');
  if (!existsSync(path)) return [];
  return [...readFileSync(path, 'utf8').matchAll(/export const PRO_[A-Z]+_PRODUCT = '([^']+)'/g)].map(
    (found) => found[1]
  );
}

const recorded = Array.isArray(STORE.subscriptions) ? STORE.subscriptions : [];
const configured = configuredProductIds();

if (!recorded.length) {
  record('subscriptions', 'products', 'note', 'the store file records none, so there is nothing to create');
}
for (const row of recorded) {
  // The store file may carry the terms itself, for an app whose price is not in
  // docs/premium.md; Mintmark's come from TERMS, which that table decided.
  const terms = { ...TERMS[row.productId], ...row };
  for (const field of ['referenceName', 'period', 'groupLevel', 'usPrice']) {
    if (terms[field] === undefined || terms[field] === '') {
      die(
        `${row.productId} has no ${field}; docs/premium.md has no row for it either, so add ` +
          `one and TERMS in this script, or put "${field}" in the store file's subscription`
      );
    }
  }
  if (OWN_STORE && configured.length && !configured.includes(row.productId)) {
    die(
      `store.json records ${row.productId} but src/shared/config.ts declares no such product; ` +
        'the app would never ask for it'
    );
  }
  const displayName = String(row.displayName || '');
  const description = String(row.description || '');
  if (!displayName || displayName.length > SUBSCRIPTION_LIMITS.displayName) {
    die(
      `${row.productId}'s display name is ${displayName.length} characters; App Store Connect ` +
        `allows ${SUBSCRIPTION_LIMITS.displayName}`
    );
  }
  if (!description || description.length > SUBSCRIPTION_LIMITS.description) {
    die(
      `${row.productId}'s description is ${description.length} characters; App Store Connect ` +
        `allows ${SUBSCRIPTION_LIMITS.description}`
    );
  }
}
for (const id of OWN_STORE ? configured : []) {
  if (!recorded.some((row) => row.productId === id)) {
    die(`src/shared/config.ts declares ${id} but the store file records no copy for it`);
  }
}

const products = recorded.map((row) => ({ ...TERMS[row.productId], ...row }));

/** The subscriptions already in a group, so a product is looked up by id rather
 *  than assumed absent. */
async function subscriptionsIn(groupId) {
  return getAll(
    `/v1/subscriptionGroups/${groupId}/subscriptions` +
      '?fields[subscriptions]=name,productId,state,subscriptionPeriod&limit=50'
  );
}

const groups = products.length
  ? await getAll(`/v1/apps/${APP}/subscriptionGroups?fields[subscriptionGroups]=referenceName&limit=50`)
  : [];

let group = null;
let groupSubscriptions = [];
for (const candidate of groups) {
  const held = await subscriptionsIn(candidate.id);
  if (held.some((row) => products.some((p) => p.productId === row.attributes?.productId))) {
    group = candidate;
    groupSubscriptions = held;
    break;
  }
}
if (!group) {
  group = groups.find((row) => row.attributes?.referenceName === GROUP_REFERENCE) || null;
  if (group) groupSubscriptions = await subscriptionsIn(group.id);
}

if (!products.length) {
  // An app with no products has no group to make or name.
} else if (group) {
  record(
    'subscriptions',
    'group',
    'unchanged',
    `${group.id} "${group.attributes?.referenceName || '(no reference name)'}"`
  );
} else if (DRY) {
  record('subscriptions', 'group', 'would-create', `reference name "${GROUP_REFERENCE}"`);
} else {
  const created = await call('/v1/subscriptionGroups', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'subscriptionGroups',
        attributes: { referenceName: GROUP_REFERENCE },
        relationships: { app: { data: { type: 'apps', id: APP } } },
      },
    }),
  });
  group = created.data;
  record('subscriptions', 'group', 'created', `${group.id} "${GROUP_REFERENCE}"`);
}

/**
 * The group needs a localized display name of its own, and it is the usual reason a
 * subscription sits in MISSING_METADATA while its own name, price and availability
 * all look complete: Apple's accepted answer on the developer forums is that every
 * subscription in a group without a localization stays there. The resource is
 * deprecated, so a refusal is reported as the one UI step it costs.
 */
async function ensureGroupLocalization(groupId, dry) {
  if (!groupId) {
    record('subscriptions', 'group localization', 'would-create', `${LOCALE} "${GROUP_REFERENCE}"`);
    return;
  }
  const localizations = await getAll(
    `/v1/subscriptionGroups/${groupId}/subscriptionGroupLocalizations` +
      '?fields[subscriptionGroupLocalizations]=locale,name&limit=20'
  );
  const existing = localizations.find((row) => row.attributes?.locale === LOCALE) || null;
  if (existing && sameCopy(existing.attributes?.name, GROUP_REFERENCE)) {
    record('subscriptions', 'group localization', 'unchanged', `${LOCALE} "${GROUP_REFERENCE}"`);
    return;
  }
  if (dry) {
    record(
      'subscriptions',
      'group localization',
      existing ? 'would-update' : 'would-create',
      `${LOCALE} "${GROUP_REFERENCE}"`
    );
    return;
  }
  const written = existing
    ? await callSafe(`/v1/subscriptionGroupLocalizations/${existing.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          data: { type: 'subscriptionGroupLocalizations', id: existing.id, attributes: { name: GROUP_REFERENCE } },
        }),
      })
    : await callSafe('/v1/subscriptionGroupLocalizations', {
        method: 'POST',
        body: JSON.stringify({
          data: {
            type: 'subscriptionGroupLocalizations',
            attributes: { locale: LOCALE, name: GROUP_REFERENCE },
            relationships: { subscriptionGroup: { data: { type: 'subscriptionGroups', id: groupId } } },
          },
        }),
      });
  if (!written.ok) {
    record(
      'subscriptions',
      'group localization',
      'differs',
      `Apple refused the write (${written.status}); add a ${LOCALE} display name to the group in ` +
        'App Store Connect and rerun — every subscription in an unlocalized group stays MISSING_METADATA'
    );
    return;
  }
  record(
    'subscriptions',
    'group localization',
    existing ? 'updated' : 'created',
    `${LOCALE} "${GROUP_REFERENCE}"`
  );
}

/**
 * App Review needs a screenshot of the product in use before a subscription can be
 * submitted, and a missing one is the other reason for MISSING_METADATA. It cannot
 * be made here — the capture has to come from a sandbox account that owns the
 * product — so this only says whether one is held.
 */
async function reportReviewScreenshot(subscriptionId, label) {
  const held = await callSafe(`/v1/subscriptions/${subscriptionId}/relationships/appStoreReviewScreenshot`);
  if (!held.ok) {
    record('review screenshot', label, 'note', `Apple answered ${held.status} reading it`);
    return;
  }
  record(
    'review screenshot',
    label,
    held.body?.data ? 'unchanged' : 'note',
    held.body?.data ? 'held' : 'missing — App Review needs a paywall capture, uploaded on the Subscription page'
  );
}

/** Availability is its own record, not a field on the subscription — a create
 *  that sends availableInAllTerritories is refused with
 *  ENTITY_ERROR.ATTRIBUTE.UNKNOWN — and a product with no availability cannot be
 *  submitted. One covering every territory is created when there is none. The
 *  endpoint is deprecated in favour of subscription plan availability, so a
 *  refusal is reported as the one UI step it costs instead of failing a run whose
 *  records are already made. */
async function ensureAvailability(subscriptionId, label) {
  const current = await callSafe(
    `/v1/subscriptions/${subscriptionId}/subscriptionAvailability` +
      '?fields[subscriptionAvailabilities]=availableInNewTerritories'
  );
  if (current.ok && current.body?.data) {
    record(
      'subscription availability',
      label,
      'unchanged',
      current.body.data.attributes?.availableInNewTerritories ? 'every territory' : 'set'
    );
    return;
  }
  if (!current.ok && current.status !== 404) {
    record(
      'subscription availability',
      label,
      'differs',
      `Apple answered ${current.status} reading it; set availability on the Subscription page`
    );
    return;
  }
  if (DRY) {
    record('subscription availability', label, 'would-create', 'every territory');
    return;
  }
  const territories = await getAll('/v1/territories?fields[territories]=currency&limit=200');
  const created = await callSafe('/v1/subscriptionAvailabilities', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'subscriptionAvailabilities',
        attributes: { availableInNewTerritories: true },
        relationships: {
          subscription: { data: { type: 'subscriptions', id: subscriptionId } },
          availableTerritories: {
            data: territories.map((row) => ({ type: 'territories', id: row.id })),
          },
        },
      },
    }),
  });
  if (!created.ok) {
    record(
      'subscription availability',
      label,
      'differs',
      `Apple refused the availability write (${created.status}); set it on the Subscription page and rerun`
    );
    return;
  }
  record('subscription availability', label, 'created', `${territories.length} territories`);
}

if (products.length) await ensureGroupLocalization(group?.id || null, DRY);

for (const product of products) {
  const label = product.productId;
  let existing = groupSubscriptions.find((row) => row.attributes?.productId === label) || null;

  if (!existing) {
    if (DRY) {
      record('subscription', label, 'would-create', `${product.period} at $${product.usPrice}`);
      record('subscription availability', label, 'would-create', 'every territory');
      record('subscription copy', label, 'would-create', `${LOCALE} display name and description`);
      record('subscription price', label, 'would-create', `$${product.usPrice} USA`);
      continue;
    }
    if (!group) die(`no subscription group to create ${label} in`);
    const created = await call('/v1/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          type: 'subscriptions',
          attributes: {
            name: product.referenceName,
            productId: label,
            subscriptionPeriod: product.period,
            familySharable: false,
            groupLevel: product.groupLevel,
          },
          relationships: { group: { data: { type: 'subscriptionGroups', id: group.id } } },
        },
      }),
    });
    existing = created.data;
    record(
      'subscription',
      label,
      'created',
      `${existing.id} "${product.referenceName}", ${product.period}, ${existing.attributes?.state || 'state pending'}`
    );
  } else {
    record(
      'subscription',
      label,
      'unchanged',
      `${existing.id}, ${existing.attributes?.state}` +
        (existing.attributes?.subscriptionPeriod && existing.attributes.subscriptionPeriod !== product.period
          ? `, but its period is ${existing.attributes.subscriptionPeriod}`
          : '')
    );
    if (existing.attributes?.subscriptionPeriod && existing.attributes.subscriptionPeriod !== product.period) {
      record(
        'subscription',
        label,
        'differs',
        `Apple has ${existing.attributes.subscriptionPeriod}; docs/premium.md decided ${product.period}, ` +
          'and a duration cannot be changed — remove the product and let this job create it again'
      );
    }
    if (existing.attributes?.name && existing.attributes.name !== product.referenceName) {
      record(
        'subscription',
        label,
        'note',
        `internal reference name is "${existing.attributes.name}", docs/premium.md says "${product.referenceName}"`
      );
    }
  }

  await ensureAvailability(existing.id, label);
  await reportReviewScreenshot(existing.id, label);

  // The localized name and description are what the paywall and the product page
  // show, and Apple refuses a submission without them for every locale.
  const localizations = await getAll(
    `/v1/subscriptions/${existing.id}/subscriptionLocalizations` +
      '?fields[subscriptionLocalizations]=locale,name,description&limit=50'
  );
  const localization = localizations.find((row) => row.attributes?.locale === LOCALE) || null;
  if (!localization) {
    if (DRY) {
      record('subscription copy', label, 'would-create', `${LOCALE} display name and description`);
    } else {
      // Created at the top level with the subscription as a relationship; the
      // nested path under /v1/subscriptions/{id} answers 405 for a POST.
      await call('/v1/subscriptionLocalizations', {
        method: 'POST',
        body: JSON.stringify({
          data: {
            type: 'subscriptionLocalizations',
            attributes: { locale: LOCALE, name: product.displayName, description: product.description },
            relationships: { subscription: { data: { type: 'subscriptions', id: existing.id } } },
          },
        }),
      });
      record(
        'subscription copy',
        label,
        'created',
        `${LOCALE} "${product.displayName}" (${product.description.length} characters)`
      );
    }
  } else {
    const drifted = ['name', 'description'].filter(
      (field) => !sameCopy(localization.attributes?.[field], field === 'name' ? product.displayName : product.description)
    );
    if (!drifted.length) {
      record('subscription copy', label, 'unchanged', `${LOCALE} matches store.json`);
    } else if (DRY) {
      record('subscription copy', label, 'would-update', drifted.join(', '));
    } else {
      const attributes = {
        name: product.displayName,
        description: product.description,
      };
      await call(`/v1/subscriptionLocalizations/${localization.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          data: { type: 'subscriptionLocalizations', id: localization.id, attributes },
        }),
      });
      record('subscription copy', label, 'updated', drifted.join(', '));
    }
  }

  // The US starting price from docs/premium.md. A price Apple already holds is
  // compared, never replaced: a price change is a business decision with a
  // scheduled date, not something a metadata job should make on a rerun.
  const points = await getAll(
    `/v1/subscriptions/${existing.id}/pricePoints?filter[territory]=USA` +
      '&fields[subscriptionPricePoints]=customerPrice&limit=200'
  );
  const point = points.find((row) => Number(row.attributes?.customerPrice) === Number(product.usPrice)) || null;
  const priceOfPoint = new Map(points.map((row) => [row.id, Number(row.attributes?.customerPrice)]));
  const held = await getAll(
    `/v1/subscriptions/${existing.id}/prices?include=subscriptionPricePoint` +
      '&fields[subscriptionPrices]=startDate&limit=200'
  );

  if (held.length) {
    const prices = [
      ...new Set(
        held
          .map((row) => {
            const pointId = row.relationships?.subscriptionPricePoint?.data?.id;
            const linked = (held.included || []).find((row2) => row2.id === pointId);
            return linked
              ? Number(linked.attributes?.customerPrice)
              : priceOfPoint.get(pointId);
          })
          .filter((price) => Number.isFinite(price))
      ),
    ];
    if (!prices.length) {
      record(
        'subscription price',
        label,
        'note',
        'Apple holds a price but the response names no price point for it; check it on the ' +
          'Subscription page'
      );
    } else {
      const matches = prices.some((price) => price === Number(product.usPrice));
      record(
        'subscription price',
        label,
        matches ? 'unchanged' : 'differs',
        matches
          ? `$${product.usPrice} USA`
          : `Apple holds ${prices.map((p) => `$${p}`).join(', ')} in USA, ` +
            `docs/premium.md decided $${product.usPrice}; change it on the Subscription page`
      );
      if (!matches) {
        // Nothing below can make the product submittable while the price is wrong.
        continue;
      }
    }
  } else {
    if (!point) {
      record(
        'subscription price',
        label,
        'differs',
        `App Store Connect offers no USA price point at $${product.usPrice}; pick one on the Subscription page`
      );
    } else if (DRY) {
      record('subscription price', label, 'would-create', `$${product.usPrice} USA (${point.id})`);
    } else {
      await call('/v1/subscriptionPrices', {
        method: 'POST',
        body: JSON.stringify({
          data: {
            type: 'subscriptionPrices',
            attributes: { startDate: null },
            relationships: {
              subscription: { data: { type: 'subscriptions', id: existing.id } },
              subscriptionPricePoint: { data: { type: 'subscriptionPricePoints', id: point.id } },
            },
          },
        }),
      });
      record('subscription price', label, 'created', `$${product.usPrice} USA (${point.id})`);
    }
  }
}

// --------------------------------------------------------------- read back

// Apple applies some of this asynchronously, so the state printed here is read
// again rather than echoed from the request.
console.log('');
console.log('=== what App Store Connect holds ===');
if (versionId) {
  const after = await call(
    `/v1/appStoreVersions/${versionId}?include=build` +
      '&fields[appStoreVersions]=versionString,appStoreState,releaseType' +
      '&fields[builds]=version,processingState'
  );
  const attached = after.included?.find((row) => row.type === 'builds');
  attachedBuild = attached?.attributes?.version ?? null;
  console.log(
    `version ${after.data.attributes.versionString}: ${after.data.id}, ${after.data.attributes.appStoreState}, ` +
      `releases ${after.data.attributes.releaseType === 'AFTER_APPROVAL' ? 'after approval' : after.data.attributes.releaseType}`
  );
  // The build is the one Apple has attached to this version, which is what the
  // store file records: a build that exists in TestFlight is not on the version
  // until it is attached, so reporting one as the other is how a release plan
  // comes to claim a version is ready to submit when it is not.
  console.log(
    `attached build: ${attached ? `${attached.attributes.version} (${attached.attributes.processingState})` : 'none'}`
  );
}
for (const product of products) {
  const subs = group ? await subscriptionsIn(group.id) : [];
  const row = subs.find((candidate) => candidate.attributes?.productId === product.productId);
  console.log(
    `subscription ${product.productId}: ${row ? `${row.id}, ${row.attributes.state}` : 'not in the group'}`
  );
}

// --------------------------------------------------------------- what's next

if (versionId && !(STORE.versionId && STORE.build && STORE.state)) {
  const fields = attachedBuild
    ? `"versionId": "${versionId}", "build": "${attachedBuild}", ` +
      `"state": "${versionState || '<the state above>'}"`
    : `"versionId": "${versionId}", "state": "${versionState || '<the state above>'}"`;
  // Regenerating the listing block is this repository's own store file's job:
  // store-state.mjs rewrites mobile/STORE-LISTING.md, which another app's store
  // file does not have.
  const then = STORE_LABEL !== 'store.json'
    ? ''
    : attachedBuild
      ? ', then run `node mobile/scripts/store-state.mjs --write`.'
      : ' once a TestFlight build is attached to this version, then run ' +
        '`node mobile/scripts/store-state.mjs --write`.';
  nextSteps.push(
    `the store file still has no versionId, build or state for ${VERSION}: add ${fields}${then}`
  );
}
nextSteps.push(
  products.length
    ? 'Each product still needs a review screenshot, the group its localized display name, and the app ' +
      'its privacy answers and review notes — all App Store Connect UI steps.'
    : 'The app still needs its privacy answers and review notes — both App Store Connect UI steps.'
);
nextSteps.push('Nothing was submitted for review.');

finish();

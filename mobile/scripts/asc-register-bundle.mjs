#!/usr/bin/env node
/**
 * asc-register-bundle.mjs — reserves a bundle identifier in the Apple Developer
 * portal through the App Store Connect API, and only that. It does not create an
 * app, a version, a capability or a certificate: an app record cannot be made by
 * the API at all, but the identifier it will be created against can, and this is
 * the one part of registering an app that a job can do.
 *
 *   node scripts/asc-register-bundle.mjs --bundle tech.innotel.zapit
 *   node scripts/asc-register-bundle.mjs --bundle tech.innotel.zapit --name ZAPIT
 *   node scripts/asc-register-bundle.mjs --bundle tech.innotel.zapit --plan
 *   node scripts/asc-register-bundle.mjs --bundle tech.innotel.zapit --fail-on-refusal
 *
 * Environment: ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY — the same key the
 * TestFlight and release jobs use. The key has to be allowed to manage
 * Certificates, Identifiers & Profiles; a key without that access is refused with
 * a 403 and the run says so instead of pretending the id exists.
 *
 * Idempotent by construction: the identifier is looked up before it is created, so
 * a rerun reports it unchanged and writes nothing. Without --fail-on-refusal a
 * refusal is reported as a note, which is what the release job wants — a bundle id
 * that Apple will not reserve should not lose the version record the same run is
 * there to create — while the dispatch job that exists only to reserve one passes
 * the flag and fails.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const API = 'https://api.appstoreconnect.apple.com';

const argv = process.argv.slice(2);
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : null;
};
const DRY = argv.includes('--plan');
const STRICT = argv.includes('--fail-on-refusal');
const SUMMARY = valueOf('--summary');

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

const IDENTIFIER = String(valueOf('--bundle') || '').trim();
if (!IDENTIFIER) die('--bundle is required (for example --bundle tech.innotel.zapit)');
if (!/^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(IDENTIFIER) || IDENTIFIER.length > 255) {
  die(`"${IDENTIFIER}" is not a bundle identifier Apple will accept`);
}
const PLATFORM = 'IOS';
/** The name is the label the portal shows; it is not the app's store name. */
const NAME = String(valueOf('--name') || '').trim() || IDENTIFIER.split('.').pop().toUpperCase();

const actions = [];
const failures = [];

function record(what, result, detail = '') {
  actions.push({ what, result, detail });
  console.log(`${result.toUpperCase().padEnd(12)} ${what}${detail ? ` — ${detail}` : ''}`);
  if (result === 'differs') failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
}

function die(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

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

/** One request that reports Apple's answer instead of exiting on it, so a refusal
 *  can be explained as the portal step it costs. */
async function callSafe(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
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

async function existing() {
  const read = await callSafe(
    `/v1/bundleIds?filter[identifier]=${encodeURIComponent(IDENTIFIER)}` +
      '&fields[bundleIds]=identifier,name,platform&limit=200'
  );
  if (!read.ok) {
    record(
      IDENTIFIER,
      'differs',
      `Apple refused the lookup (${read.status}); the key needs Certificates, Identifiers & Profiles ` +
        'access, or reserve the identifier in the portal under Identifiers'
    );
    return { read: null };
  }
  const rows = read.body?.data || [];
  return { read: rows.find((row) => row.attributes?.identifier === IDENTIFIER) || null };
}

const { read } = await existing();

if (!read && failures.length) {
  // The lookup itself failed, so nothing can be concluded about the identifier.
} else if (read && read.attributes?.platform === 'MAC_OS') {
  record(
    IDENTIFIER,
    'differs',
    `the portal holds it for MAC_OS, so it cannot sign an iOS build; reserve a separate iOS identifier`
  );
} else if (read) {
  // The portal makes new identifiers UNIVERSAL unless asked otherwise, and a
  // universal App ID signs an iOS build exactly like an IOS one.
  const platform = read.attributes?.platform || PLATFORM;
  record(
    IDENTIFIER,
    'unchanged',
    `${read.id} "${read.attributes?.name || '(no name)'}", ${platform}` +
      (platform === 'UNIVERSAL' ? ' (universal, covers iOS)' : '')
  );
} else if (DRY) {
  record(IDENTIFIER, 'would-create', `"${NAME}", ${PLATFORM}`);
} else {
  const created = await callSafe('/v1/bundleIds', {
    method: 'POST',
    body: JSON.stringify({
      data: { type: 'bundleIds', attributes: { identifier: IDENTIFIER, name: NAME, platform: PLATFORM } },
    }),
  });
  if (created.ok) {
    record(IDENTIFIER, 'created', `${created.body?.data?.id || '(id pending)'} "${NAME}", ${PLATFORM}`);
  } else if (created.status === 409 || /already/i.test(JSON.stringify(created.body || ''))) {
    // Registered between the lookup and the write; that is the wanted end state.
    record(IDENTIFIER, 'unchanged', 'Apple reports it is already registered');
  } else {
    const detail =
      created.status === 403
        ? 'this key may not manage identifiers; give it Certificates, Identifiers & Profiles access, or ' +
          'reserve it under Identifiers in the developer portal'
        : `Apple refused the write (${created.status}); reserve it under Identifiers in the developer portal`;
    record(IDENTIFIER, 'differs', detail);
  }
}

if (SUMMARY) {
  const lines = [
    `# Bundle identifier — ${IDENTIFIER}`,
    '',
    '| Identifier | Result | Detail |',
    '| --- | --- | --- |',
    ...actions.map((a) => `| \`${a.what}\` | ${a.result} | ${a.detail || ''} |`),
    '',
    'An app record still has to be created in App Store Connect by an Admin or Account Holder: ' +
      'the API can reserve the identifier, but not create the app.',
    '',
  ];
  appendFileSync(SUMMARY, `${lines.join('\n')}\n`);
}

const counts = {};
for (const action of actions) counts[action.result] = (counts[action.result] || 0) + 1;
console.log(
  `::notice::${DRY ? 'plan only, nothing written' : 'bundle identifier'} — ` +
    Object.entries(counts)
      .map(([result, n]) => `${n} ${result}`)
      .join(', ')
);

if (failures.length) {
  for (const failure of failures) console.error(`::error::${failure}`);
  if (STRICT) process.exit(1);
}

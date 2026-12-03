/**
 * Lists what App Store Connect holds for one app: its pre-release versions and every
 * build under them, with the marketing version, the build number and the processing
 * state Apple reports.
 *
 * It exists to answer "did Apple take this build" from a workflow log, without an App
 * Store Connect login, when an upload reported success and the build did not show up.
 * The same question the TestFlight job's compliance step asks, but for every build
 * rather than one version, and with no waiting: whatever Apple holds is printed as is.
 *
 * Read-only by construction: every request is a GET and there is no write path here.
 *
 * ASC_APP_ID is the numeric app record, not the bundle id, so the lookup cannot land on
 * another app in the team.
 */
import { createPrivateKey, sign } from 'node:crypto';

const API = 'https://api.appstoreconnect.apple.com';
const issuer = (process.env.ASC_ISSUER_ID || '').trim();
const keyId = (process.env.ASC_KEY_ID || '').trim();
const pem = (process.env.ASC_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
const APP_ID = (process.env.ASC_APP_ID || '6834939837').trim();

for (const [name, value] of [['ASC_ISSUER_ID', issuer], ['ASC_KEY_ID', keyId], ['ASC_PRIVATE_KEY', pem], ['ASC_APP_ID', APP_ID]]) {
  if (!value) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
}

const key = createPrivateKey({ key: pem, format: 'pem' });
let token = '';
let minted = 0;

function bearer() {
  const now = Math.floor(Date.now() / 1000);
  if (token && now - minted < 600) return token;
  const head = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: issuer, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' })).toString('base64url');
  // JOSE wants the raw r||s pair; node's default DER encoding is rejected by Apple.
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  token = `${head}.${body}.${sig}`;
  minted = now;
  return token;
}

async function call(path) {
  const res = await fetch(API + path, { headers: { authorization: `Bearer ${bearer()}`, accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status} · ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Follows links.next so a list is complete, not just its first page. */
async function all(path, onPage) {
  const rows = [];
  let next = path;
  while (next) {
    const page = await call(next);
    rows.push(...(page?.data || []));
    if (onPage) onPage(page);
    const linked = page?.links?.next;
    next = linked ? linked.replace(API, '') : '';
  }
  return rows;
}

const app = await call(`/v1/apps/${APP_ID}?fields[apps]=name,bundleId`);
const name = app?.data?.attributes?.name || '(unnamed app)';
const bundle = app?.data?.attributes?.bundleId || '(no bundle id)';
console.log(`${name} (${bundle}) · app ${APP_ID}`);

const versions = await all(`/v1/preReleaseVersions?filter[app]=${APP_ID}&limit=200&fields[preReleaseVersions]=version,platform`);
const versionLabel = new Map(versions.map((row) => [row.id, row.attributes?.version || '?']));

const pre = new Map();
const builds = await all(
  `/v1/builds?filter[app]=${APP_ID}&limit=200&include=preReleaseVersion&sort=-uploadedDate&fields[builds]=version,processingState,uploadedDate,expired,usesNonExemptEncryption,preReleaseVersion`,
  (page) => {
    for (const row of page?.included || []) {
      if (row.type === 'preReleaseVersions') pre.set(row.id, row.attributes?.version || '?');
    }
  }
);

console.log(`pre-release versions: ${versions.map((row) => row.attributes?.version || '?').join(', ') || 'none'}`);
console.log(`builds: ${builds.length}${builds.length ? ' (newest upload first)' : ''}`);

const rows = builds.map((build) => {
  const id = build.relationships?.preReleaseVersion?.data?.id;
  const compliance = build.attributes?.usesNonExemptEncryption;
  return {
    version: versionLabel.get(id) || pre.get(id) || '(unknown)',
    build: String(build.attributes?.version ?? '?'),
    state: build.attributes?.processingState || '?',
    // Apple does not always answer in Z; an offset here would make the column a lie.
    uploaded: build.attributes?.uploadedDate
      ? new Date(build.attributes.uploadedDate).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z')
      : '',
    compliance: compliance === false ? 'answered' : compliance === true ? 'NON-EXEMPT' : 'missing',
    expired: build.attributes?.expired ? 'expired' : '',
  };
});

if (rows.length) {
  const columns = [
    ['version', 'version'],
    ['build', 'build'],
    ['state', 'state'],
    ['uploaded (UTC)', 'uploaded'],
    ['compliance', 'compliance'],
    ['expired', 'expired'],
  ];
  const width = columns.map(([label, key]) => Math.max(label.length, ...rows.map((row) => row[key].length)));
  const line = (cells) => cells.map((cell, index) => cell.padEnd(width[index])).join('  ').trimEnd();
  console.log('');
  console.log(line(columns.map(([label]) => label)));
  for (const row of rows) console.log(line(columns.map(([, key]) => row[key])));
  console.log('');

  // Per version, so a version with no build at all is as visible as a missing number.
  const byVersion = new Map();
  for (const row of rows) {
    if (!byVersion.has(row.version)) byVersion.set(row.version, []);
    byVersion.get(row.version).push(row);
  }
  for (const row of versions) {
    const label = row.attributes?.version || '?';
    const held = byVersion.get(label);
    console.log(held ? `  ${label}: ${held.map((build) => `${build.build} (${build.state})`).join(', ')}` : `  ${label}: no builds`);
  }

  // Anything Apple has not accepted is the reason a build is not installable, so it is
  // surfaced as an annotation where the run summary shows it.
  for (const row of rows) {
    if (row.state !== 'VALID') {
      console.log(`::warning::version ${row.version} build ${row.build} is ${row.state}`);
    }
  }
} else {
  console.log('Apple lists no builds for this app.');
}

if (rows.some((row) => row.state === 'PROCESSING')) {
  console.log('at least one build is still PROCESSING; Apple has it and has not finished with it');
}

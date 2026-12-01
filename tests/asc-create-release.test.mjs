// Rerun safety: mobile/scripts/asc-create-release.mjs creates the 1.2 version
// record and the two Pro subscriptions in App Store Connect, so the thing that
// matters most about it is what a second run does. These cases run it twice
// against a stand-in API: the first run creates, and the second has to issue
// nothing but GETs and leave every id where the first one put it. The stand-in
// keeps its state in a file, which is what makes the two runs see each other at
// all — a fresh process per run, the same account across both.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'mobile/scripts/asc-create-release.mjs');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

/** Checkouts made by a case, removed after it. */
const checkouts = [];

afterEach(() => {
  while (checkouts.length) rmSync(checkouts.pop(), { recursive: true, force: true });
});

/** The stand-in API. It answers the endpoints the script uses, records every
 *  request to a log, and keeps what it holds in a JSON file so a second process
 *  sees the first run's records. Written in plain string concatenation because
 *  it is a fixture, not a module of its own. */
const STUB = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const LOG = process.env.STUB_LOG;
const STATE_FILE = process.env.STUB_STATE;
const state = {
  versions: [
    {
      id: 'v-1.1',
      type: 'appStoreVersions',
      attributes: { versionString: '1.1', appStoreState: 'READY_FOR_SALE', releaseType: 'AFTER_APPROVAL' },
    },
  ],
  versionLocs: {
    'v-1.1': [
      {
        id: 'vl-1.1',
        type: 'appStoreVersionLocalizations',
        attributes: { locale: 'en-US', supportUrl: 'https://mint.innotel.tech/support' },
      },
    ],
  },
  apps: [],
  // The app information Apple holds: one editable record, named as this
  // repository's store.json names the app, so a run that matches writes nothing.
  appInfos: [{ id: 'ai-1', type: 'appInfos', attributes: { state: 'PREPARE_FOR_SUBMISSION' } }],
  appInfoLocs: [
    { id: 'ail-1', type: 'appInfoLocalizations', attributes: { locale: 'en-US', name: 'Mintmark Appraisal' } },
  ],
  groups: [],
  groupLocs: {},
  subscriptions: {},
  subLocs: {},
  prices: {},
  avail: {},
  seq: 0,
};
if (existsSync(STATE_FILE)) Object.assign(state, JSON.parse(readFileSync(STATE_FILE, 'utf8')));
const nextId = (prefix) => prefix + '-' + (state.seq += 1);
const reply = (body, status = 200) => {
  writeFileSync(STATE_FILE, JSON.stringify(state));
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  const parts = u.pathname.split('/').filter(Boolean);
  appendFileSync(LOG, method + ' ' + u.pathname + '\\n');

  // The lookup a store file without an appId relies on: Apple's answer for one
  // bundle id, where state.apps is what the portal click would have created.
  if (u.pathname === '/v1/apps' && method === 'GET') {
    const wanted = u.searchParams.get('filter[bundleId]');
    const apps = (state.apps || []).filter((app) => app.attributes.bundleId === wanted);
    return reply({ data: apps, links: {} });
  }
  if (parts[0] === 'v1' && parts[1] === 'apps' && parts[3] === 'appInfos') {
    return reply({ data: state.appInfos, included: state.appInfoLocs, links: {} });
  }
  if (parts[1] === 'appInfoLocalizations' && method === 'PATCH') {
    // A name another developer holds is refused exactly as Apple refuses it.
    if (body.data.attributes.name === 'CourseMate') {
      return reply(
        {
          errors: [
            {
              status: '409',
              code: 'ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE.DIFFERENT_ACCOUNT',
              title: 'The provided entity includes an attribute with a value that has already been used on a different account.',
              detail: 'The app name you entered is already being used. If you have trademark rights to this name and would like it released for your use, submit a claim.',
            },
          ],
        },
        409
      );
    }
    const row = (state.appInfoLocs || []).find((loc) => loc.id === parts[2]);
    if (row) Object.assign(row.attributes, body.data.attributes);
    return reply({ data: row });
  }
  if (parts[0] === 'v1' && parts[1] === 'apps' && parts[3] === 'appStoreVersions') {
    return reply({ data: state.versions, links: {} });
  }
  if (u.pathname === '/v1/appStoreVersions' && method === 'POST') {
    const row = {
      id: nextId('v'),
      type: 'appStoreVersions',
      attributes: Object.assign({}, body.data.attributes, { appStoreState: 'PREPARE_FOR_SUBMISSION' }),
    };
    state.versions.push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'appStoreVersions' && parts.length === 3) {
    return reply({ data: state.versions.find((row) => row.id === parts[2]) });
  }
  if (parts[1] === 'appStoreVersions' && parts[3] === 'appStoreVersionLocalizations') {
    if (method === 'GET') return reply({ data: state.versionLocs[parts[2]] || [], links: {} });
    const row = {
      id: nextId('vl'),
      type: 'appStoreVersionLocalizations',
      attributes: Object.assign({}, body.data.attributes),
    };
    (state.versionLocs[parts[2]] = state.versionLocs[parts[2]] || []).push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'appStoreVersionLocalizations' && method === 'PATCH') {
    for (const list of Object.values(state.versionLocs)) {
      const row = list.find((candidate) => candidate.id === parts[2]);
      if (row) Object.assign(row.attributes, body.data.attributes);
    }
    return reply({ data: { id: parts[2] } });
  }
  if (parts[0] === 'v1' && parts[1] === 'apps' && parts[3] === 'subscriptionGroups') {
    return reply({ data: state.groups, links: {} });
  }
  if (u.pathname === '/v1/subscriptionGroups' && method === 'POST') {
    const row = {
      id: nextId('g'),
      type: 'subscriptionGroups',
      attributes: { referenceName: body.data.attributes.referenceName },
    };
    state.groups.push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'subscriptionGroups' && parts[3] === 'subscriptions') {
    return reply({ data: state.subscriptions[parts[2]] || [], links: {} });
  }
  if (u.pathname === '/v1/subscriptions' && method === 'POST') {
    const groupId = body.data.relationships.group.data.id;
    const row = {
      id: nextId('s'),
      type: 'subscriptions',
      attributes: Object.assign({}, body.data.attributes, { state: 'READY_TO_SUBMIT' }),
    };
    (state.subscriptions[groupId] = state.subscriptions[groupId] || []).push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'subscriptions' && parts[3] === 'subscriptionLocalizations') {
    // Only the read is nested; a POST here is 405 at Apple, so it is 405 here too.
    if (method !== 'GET') return reply({ errors: [{ status: '405', code: 'METHOD_NOT_ALLOWED' }] }, 405);
    return reply({ data: state.subLocs[parts[2]] || [], links: {} });
  }
  if (u.pathname === '/v1/subscriptionLocalizations' && method === 'POST') {
    const subId = body.data.relationships.subscription.data.id;
    const row = {
      id: nextId('sl'),
      type: 'subscriptionLocalizations',
      attributes: Object.assign({}, body.data.attributes),
    };
    (state.subLocs[subId] = state.subLocs[subId] || []).push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'subscriptionLocalizations' && method === 'PATCH') {
    for (const list of Object.values(state.subLocs)) {
      const row = list.find((candidate) => candidate.id === parts[2]);
      if (row) Object.assign(row.attributes, body.data.attributes);
    }
    return reply({ data: { id: parts[2] } });
  }
  if (parts[1] === 'subscriptionGroups' && parts[3] === 'subscriptionGroupLocalizations') {
    return reply({ data: state.groupLocs[parts[2]] || [], links: {} });
  }
  if (u.pathname === '/v1/subscriptionGroupLocalizations' && method === 'POST') {
    const groupId = body.data.relationships.subscriptionGroup.data.id;
    const row = { id: nextId('gl'), type: 'subscriptionGroupLocalizations', attributes: { ...body.data.attributes } };
    (state.groupLocs[groupId] = state.groupLocs[groupId] || []).push(row);
    return reply({ data: row }, 201);
  }
  if (parts[1] === 'subscriptions' && parts[3] === 'relationships' && parts[4] === 'appStoreReviewScreenshot') {
    return reply({ data: null });
  }
  if (parts[1] === 'subscriptions' && parts[3] === 'subscriptionAvailability') {
    const set = state.avail[parts[2]];
    if (!set) return reply({ data: null }, 404);
    return reply({
      data: { type: 'subscriptionAvailabilities', id: set.id, attributes: { availableInNewTerritories: true } },
    });
  }
  if (parts[1] === 'territories') {
    return reply({
      data: [
        { id: 'USA', type: 'territories' },
        { id: 'GBR', type: 'territories' },
      ],
      links: {},
    });
  }
  if (u.pathname === '/v1/subscriptionAvailabilities' && method === 'POST') {
    const subId = body.data.relationships.subscription.data.id;
    state.avail[subId] = {
      id: nextId('sa'),
      territories: body.data.relationships.availableTerritories.data.length,
    };
    return reply({ data: { id: state.avail[subId].id } }, 201);
  }
  if (parts[1] === 'subscriptions' && parts[3] === 'pricePoints') {
    return reply({
      data: [
        { id: 'pp-299', type: 'subscriptionPricePoints', attributes: { customerPrice: '2.99' } },
        { id: 'pp-399', type: 'subscriptionPricePoints', attributes: { customerPrice: '3.99' } },
        { id: 'pp-2499', type: 'subscriptionPricePoints', attributes: { customerPrice: '24.99' } },
      ],
      links: {},
    });
  }
  if (parts[1] === 'subscriptions' && parts[3] === 'prices') {
    const held = state.prices[parts[2]] || [];
    return reply({
      data: held.map((row) => ({
        type: 'subscriptionPrices',
        id: row.id,
        relationships: { subscriptionPricePoint: { data: { type: 'subscriptionPricePoints', id: row.pointId } } },
      })),
      included: held.map((row) => ({
        type: 'subscriptionPricePoints',
        id: row.pointId,
        attributes: { customerPrice: row.customerPrice },
      })),
      links: {},
    });
  }
  if (u.pathname === '/v1/subscriptionPrices' && method === 'POST') {
    const prices = { 'pp-399': '3.99', 'pp-2499': '24.99' };
    const pointId = body.data.relationships.subscriptionPricePoint.data.id;
    const subId = body.data.relationships.subscription.data.id;
    (state.prices[subId] = state.prices[subId] || []).push({
      id: nextId('sp'),
      pointId,
      customerPrice: prices[pointId],
    });
    return reply({ data: { id: nextId('sp') } }, 201);
  }
  return reply({ errors: [{ status: '404', code: 'NOT_FOUND', detail: 'no stub for ' + u.pathname }] }, 404);
};
`;

/** A throwaway checkout: a .git marker, the script, the copy it reads, and the
 *  stand-in API it is pointed at. Nothing in the real checkout is touched. */
function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'asc-create-release-'));
  checkouts.push(root);
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'mobile/scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'mobile/scripts/asc-create-release.mjs'));
  // Beside it, the module it imports: the App Store name limit.
  copyFileSync(join(ROOT, 'mobile/scripts/app-store.mjs'), join(root, 'mobile/scripts/app-store.mjs'));
  // The script reads the Pro product ids from the shared config.
  mkdirSync(join(root, 'src/shared'), { recursive: true });
  copyFileSync(join(ROOT, 'src/shared/config.ts'), join(root, 'src/shared/config.ts'));
  copyFileSync(join(ROOT, 'store.json'), join(root, 'store.json'));
  writeFileSync(join(root, 'asc-stub.mjs'), STUB);
  return root;
}

const statePath = (root) => join(root, 'asc-state.json');
const logPath = (root) => join(root, 'asc-requests.log');

/** What the stand-in account holds, or null before the first write. */
const held = (root) =>
  existsSync(statePath(root)) ? JSON.parse(readFileSync(statePath(root), 'utf8')) : null;

const requests = (root) =>
  existsSync(logPath(root)) ? readFileSync(logPath(root), 'utf8').trim().split('\n').filter(Boolean) : [];

/** One run of the script, against the same stand-in account every time. The log
 *  is truncated first so a case can tell one run's requests from the last. */
function run(root, ...args) {
  writeFileSync(logPath(root), '');
  return spawnSync(
    process.execPath,
    ['--import', pathToFileURL(join(root, 'asc-stub.mjs')).href, join(root, 'mobile/scripts/asc-create-release.mjs'), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        ASC_KEY_ID: 'STUBKEY123',
        ASC_ISSUER_ID: '00000000-0000-0000-0000-00000000000a',
        ASC_PRIVATE_KEY: PEM,
        STUB_STATE: statePath(root),
        STUB_LOG: logPath(root),
      },
    }
  );
}

describe('creating the 1.2 records', () => {
  it('creates the version, the group, both products and their prices once', () => {
    const root = checkout();
    const first = run(root);

    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);

    // Apple's ids are replaced with :id so the expectation reads as the order of
    // records created rather than as this stub's numbering.
    const writes = requests(root)
      .filter((line) => !line.startsWith('GET '))
      .map((line) => line.replace(/\/(?:vl|sl|v|g|s|sp|pp)-\d+/g, '/:id'));
    expect(writes).toEqual([
      'POST /v1/appStoreVersions',
      'POST /v1/appStoreVersions/:id/appStoreVersionLocalizations',
      'POST /v1/subscriptionGroups',
      'POST /v1/subscriptionGroupLocalizations',
      'POST /v1/subscriptions',
      'POST /v1/subscriptionAvailabilities',
      'POST /v1/subscriptionLocalizations',
      'POST /v1/subscriptionPrices',
      'POST /v1/subscriptions',
      'POST /v1/subscriptionAvailabilities',
      'POST /v1/subscriptionLocalizations',
      'POST /v1/subscriptionPrices',
    ]);

    const account = held(root);
    expect(account.versions.map((row) => row.attributes.versionString)).toEqual(['1.1', '1.2']);
    const version = account.versions.find((row) => row.attributes.versionString === '1.2');
    expect(version.attributes.releaseType).toBe('AFTER_APPROVAL');
    // The support URL a new localization cannot be created without is inherited
    // from the version Apple sells today, not invented.
    expect(account.versionLocs[version.id][0].attributes.supportUrl).toBe('https://mint.innotel.tech/support');
    expect(account.groups).toHaveLength(1);
    // Without this every product in the group stays MISSING_METADATA.
    expect(account.groupLocs[account.groups[0].id]).toHaveLength(1);
    expect(account.groupLocs[account.groups[0].id][0].attributes).toEqual({
      locale: 'en-US',
      name: 'Mintmark Pro',
    });

    const products = Object.values(account.subscriptions).flat();
    expect(products.map((row) => row.attributes.productId).sort()).toEqual([
      'us.inotel.mintmark.pro.monthly',
      'us.inotel.mintmark.pro.yearly',
    ]);
    for (const product of products) {
      expect(account.subLocs[product.id]).toHaveLength(1);
      expect(account.prices[product.id]).toHaveLength(1);
      // Availability is its own record: a create carrying it was refused by the
      // live API with ENTITY_ERROR.ATTRIBUTE.UNKNOWN.
      expect(account.avail[product.id].territories).toBe(2);
      expect(product.attributes.availableInAllTerritories).toBeUndefined();
    }
  });

  it('a rerun creates nothing', () => {
    const root = checkout();
    expect(run(root).status).toBe(0);
    const after = held(root);

    const second = run(root);
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);

    // The whole point: only reads. Anything else would be a second version, a
    // second group, a duplicate product, localization or price.
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
    expect(second.stdout).not.toContain('CREATED');
    expect(second.stdout).toContain('UNCHANGED');
    // And nothing Apple holds moved: same ids, same records, same prices.
    expect(held(root)).toEqual(after);
  });

  it('--store creates an app with no products, and no group at all', () => {
    // One script, every app: a store file with no subscriptions array is an app
    // that sells nothing, so the run makes a version and its copy and stops.
    const root = checkout();
    mkdirSync(join(root, 'zapit'), { recursive: true });
    writeFileSync(
      join(root, 'zapit/store.json'),
      JSON.stringify(
        {
          app: 'ZAPIT',
          appId: '0000000001',
          bundleId: 'us.inotel.zapit',
          platform: 'IOS',
          version: '1.0',
          whatsNew: 'First release.',
          description: 'Send a file to the phone next to you.',
          keywords: 'transfer,file,webrtc',
          promotionalText: 'Nothing leaves the two devices.',
        },
        null,
        2
      )
    );

    const run1 = run(root, '--store', 'zapit/store.json');
    expect(run1.stderr).toBe('');
    expect(run1.status).toBe(0);

    const writes = requests(root)
      .filter((line) => !line.startsWith('GET '))
      .map((line) => line.replace(/\/(?:vl|sl|v|g|s|sp|pp)-\d+/g, '/:id'));
    expect(writes).toEqual([
      'POST /v1/appStoreVersions',
      'POST /v1/appStoreVersions/:id/appStoreVersionLocalizations',
      // The store file names the app ZAPIT; the app information Apple holds says
      // Mintmark Appraisal, so the name is applied in the same run.
      'PATCH /v1/appInfoLocalizations/ail-1',
    ]);
    // Nothing looked for a product or a group either.
    expect(requests(root).some((line) => line.includes('subscription'))).toBe(false);
    expect(run1.stdout).toContain('the store file records none');
    expect(held(root).appInfoLocs[0].attributes.name).toBe('ZAPIT');

    const account = held(root);
    expect(account.groups).toEqual([]);
    expect(account.versions.map((row) => row.attributes.versionString)).toEqual(['1.1', '1.0']);

    // And a rerun is still reads only.
    expect(run(root, '--store', 'zapit/store.json').status).toBe(0);
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
  });

  it('a plan for an app with no record says so and writes nothing', () => {
    // ZAPIT's position: the identifier is reserved but /v1/apps has no POST, so its
    // store file carries no appId. A plan has to be able to run anyway — it is the
    // thing that tells you which records are still missing and why.
    const root = checkout();
    mkdirSync(join(root, 'zapit'), { recursive: true });
    writeFileSync(
      join(root, 'zapit/store.json'),
      JSON.stringify(
        {
          app: 'ZAPIT File Transfer',
          bundleId: 'tech.innotel.zapit',
          platform: 'IOS',
          version: '1.0',
          description: 'Send a file to the phone next to you.',
        },
        null,
        2
      )
    );

    const plan = run(root, '--store', 'zapit/store.json', '--plan');
    expect(plan.stderr).toBe('');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('tech.innotel.zapit');
    expect(plan.stdout).toContain('WOULD-CREATE version: 1.0');
    expect(plan.stdout).toContain('the store file records none');
    // It looked the bundle id up — and only looked: one read, no writes. The stub
    // persists on any request, so the state file exists; what matters is that it
    // holds nothing this run made.
    expect(requests(root)).toEqual(['GET /v1/apps']);
    expect(held(root).versions.map((row) => row.attributes.versionString)).toEqual(['1.1']);
    expect(held(root).groups).toEqual([]);

    // A write run cannot invent the app either, so it names the one step that can.
    const write = run(root, '--store', 'zapit/store.json');
    expect(write.status).toBe(1);
    expect(write.stderr).toContain('My Apps');
    expect(write.stderr).toContain('appId');
    expect(write.stderr).toContain('zapit/store.json');
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
  });

  it('finds the app record by bundle id when the store file has no appId', () => {
    // The portal click is the last step: once the record exists, the bundle id in
    // the store file is enough to find it, and no id is read off the portal and
    // pasted back. This is ZAPIT's position the moment its record is created.
    const root = checkout();
    mkdirSync(join(root, 'zapit'), { recursive: true });
    writeFileSync(
      join(root, 'zapit/store.json'),
      JSON.stringify(
        {
          app: 'ZAPIT File Transfer',
          bundleId: 'tech.innotel.zapit',
          platform: 'IOS',
          version: '1.0',
          description: 'Send a file to the phone next to you.',
          promotionalText: 'Nothing leaves the two devices.',
        },
        null,
        2
      )
    );
    // What the app record looks like after it is created in the portal.
    writeFileSync(
      statePath(root),
      JSON.stringify({
        apps: [
          {
            id: '0000000001',
            type: 'apps',
            attributes: { name: 'ZAPIT File Transfer', bundleId: 'tech.innotel.zapit' },
          },
        ],
      })
    );

    const plan = run(root, '--store', 'zapit/store.json', '--plan');
    expect(plan.stderr).toBe('');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('FOUND');
    expect(plan.stdout).toContain('0000000001');
    expect(plan.stdout).toContain('WOULD-CREATE version: 1.0');
    expect(plan.stdout).not.toContain('holds no app record');
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);

    const write = run(root, '--store', 'zapit/store.json');
    expect(write.stderr).toBe('');
    expect(write.status).toBe(0);
    const writes = requests(root)
      .filter((line) => !line.startsWith('GET '))
      .map((line) => line.replace(/\/(?:vl|v)-\d+/g, '/:id'));
    expect(writes).toEqual([
      'POST /v1/appStoreVersions',
      'POST /v1/appStoreVersions/:id/appStoreVersionLocalizations',
      // The resolved record is still named Mintmark Appraisal in the stub, and this
      // file names the app ZAPIT File Transfer, so the run renames it too.
      'PATCH /v1/appInfoLocalizations/ail-1',
    ]);
    expect(held(root).versions.map((row) => row.attributes.versionString)).toContain('1.0');
  });

  it("applies the store file's app name, once, and only when it is asked to", () => {
    // CourseMate's position: the record exists and is named COURSEMATE Buddy. The
    // store file is the name of record, so a plan says what it would change, a write
    // run changes it, and a rerun finds nothing left to do.
    const root = checkout();
    mkdirSync(join(root, 'coursemate'), { recursive: true });
    writeFileSync(
      join(root, 'coursemate/store.json'),
      JSON.stringify(
        {
          app: 'CourseMate Study',
          appId: '6829340734',
          bundleId: 'us.innotel.coursemate',
          platform: 'IOS',
          version: '1.0',
          description: 'Copy Apple holds.',
          keywords: 'study,notes',
          promotionalText: 'Promo copy.',
        },
        null,
        2
      )
    );
    writeFileSync(
      statePath(root),
      JSON.stringify({
        versions: [
          {
            id: 'v-1.0',
            type: 'appStoreVersions',
            attributes: {
              versionString: '1.0',
              appStoreState: 'PREPARE_FOR_SUBMISSION',
              releaseType: 'AFTER_APPROVAL',
              platform: 'IOS',
            },
          },
        ],
        versionLocs: {
          'v-1.0': [
            {
              id: 'vl-1.0',
              type: 'appStoreVersionLocalizations',
              attributes: {
                locale: 'en-US',
                supportUrl: 'https://coursemate.innotel.tech/',
                description: 'Copy Apple holds.',
                keywords: 'study,notes',
                promotionalText: 'Promo copy.',
              },
            },
          ],
        },
        appInfoLocs: [
          {
            id: 'ail-1',
            type: 'appInfoLocalizations',
            attributes: { locale: 'en-US', name: 'COURSEMATE Buddy' },
          },
        ],
      })
    );

    const plan = run(root, '--store', 'coursemate/store.json', '--plan');
    expect(plan.stderr).toBe('');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toMatch(/WOULD-UPDATE\s+app name/);
    expect(plan.stdout).toContain('"COURSEMATE Buddy"');
    expect(plan.stdout).toContain('"CourseMate Study"');
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
    expect(held(root).appInfoLocs[0].attributes.name).toBe('COURSEMATE Buddy');

    const write = run(root, '--store', 'coursemate/store.json');
    expect(write.stderr).toBe('');
    expect(write.status).toBe(0);
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([
      'PATCH /v1/appInfoLocalizations/ail-1',
    ]);
    expect(held(root).appInfoLocs[0].attributes.name).toBe('CourseMate Study');

    const again = run(root, '--store', 'coursemate/store.json');
    expect(again.stdout).toMatch(/UNCHANGED\s+app name/);
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
  });

  it('reports a name Apple already uses as a decision, not a crash', () => {
    // The live refusal for CourseMate: ENTITY_ERROR...DUPLICATE.DIFFERENT_ACCOUNT,
    // a 409 saying another developer holds the name. That is a naming decision and
    // a trademark claim, so the run says so in a sentence and changes nothing.
    const root = checkout();
    mkdirSync(join(root, 'coursemate'), { recursive: true });
    writeFileSync(
      join(root, 'coursemate/store.json'),
      JSON.stringify(
        {
          app: 'CourseMate',
          appId: '6829340734',
          bundleId: 'us.innotel.coursemate',
          platform: 'IOS',
          version: '1.0',
          description: 'Copy Apple holds.',
          keywords: 'study,notes',
          promotionalText: 'Promo copy.',
        },
        null,
        2
      )
    );
    writeFileSync(
      statePath(root),
      JSON.stringify({
        versions: [
          {
            id: 'v-1.0',
            type: 'appStoreVersions',
            attributes: {
              versionString: '1.0',
              appStoreState: 'PREPARE_FOR_SUBMISSION',
              releaseType: 'AFTER_APPROVAL',
              platform: 'IOS',
            },
          },
        ],
        versionLocs: {
          'v-1.0': [
            {
              id: 'vl-1.0',
              type: 'appStoreVersionLocalizations',
              attributes: {
                locale: 'en-US',
                supportUrl: 'https://coursemate.innotel.tech/',
                description: 'Copy Apple holds.',
                keywords: 'study,notes',
                promotionalText: 'Promo copy.',
              },
            },
          ],
        },
        appInfoLocs: [
          { id: 'ail-1', type: 'appInfoLocalizations', attributes: { locale: 'en-US', name: 'COURSEMATE Buddy' } },
        ],
      })
    );

    const plan = run(root, '--store', 'coursemate/store.json', '--plan');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toMatch(/WOULD-UPDATE\s+app name/);

    const write = run(root, '--store', 'coursemate/store.json');
    expect(write.status).toBe(1);
    expect(write.stderr).toContain('already used on a different account');
    expect(write.stderr).toContain('trademark claim');
    // The record keeps the name it had: nothing was half-applied.
    expect(held(root).appInfoLocs[0].attributes.name).toBe('COURSEMATE Buddy');
  });

  it('--diff-copy prints the copy a write would replace, and writes nothing', () => {
    // An editable version holding copy, so the run is in the branch that would
    // update a localization: one field with text on both sides, one empty at Apple.
    const root = checkout();
    mkdirSync(join(root, 'zapit'), { recursive: true });
    writeFileSync(
      join(root, 'zapit/store.json'),
      JSON.stringify(
        {
          app: 'Mintmark Appraisal',
          appId: '6834939837',
          bundleId: 'us.inotel.mintmark',
          platform: 'IOS',
          version: '1.0',
          description: 'A description the store file holds.',
          keywords: 'coin,grade',
          promotionalText: 'Promotional copy the store file holds.',
        },
        null,
        2
      )
    );
    writeFileSync(
      statePath(root),
      JSON.stringify({
        versions: [
          {
            id: 'v-1.0',
            type: 'appStoreVersions',
            attributes: {
              versionString: '1.0',
              appStoreState: 'PREPARE_FOR_SUBMISSION',
              releaseType: 'AFTER_APPROVAL',
              platform: 'IOS',
            },
          },
        ],
        versionLocs: {
          'v-1.0': [
            {
              id: 'vl-1.0',
              type: 'appStoreVersionLocalizations',
              attributes: {
                locale: 'en-US',
                supportUrl: 'https://mint.innotel.tech/support',
                description: 'Copy App Store Connect holds now.',
                keywords: 'coin,grade',
                promotionalText: '',
              },
            },
          ],
        },
      })
    );

    const diff = run(root, '--store', 'zapit/store.json', '--diff-copy');
    expect(diff.stderr).toBe('');
    expect(diff.status).toBe(0);
    expect(diff.stdout).toContain('WOULD-UPDATE');
    expect(diff.stdout).toContain('What a write would replace');
    expect(diff.stdout).toContain('### description');
    expect(diff.stdout).toContain('App Store Connect now');
    expect(diff.stdout).toContain('Copy App Store Connect holds now.');
    expect(diff.stdout).toContain('A description the store file holds.');
    // An empty field at Apple is shown as such rather than as blank space, and the
    // keywords agree, so that field is not printed at all.
    expect(diff.stdout).toContain('(empty)');
    expect(diff.stdout).not.toContain('### keywords');
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
  });

  it('a plan reports what it would create and writes nothing', () => {
    const root = checkout();
    const plan = run(root, '--plan');

    expect(plan.stderr).toBe('');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('WOULD-CREATE version: 1.2');
    expect(requests(root).filter((line) => !line.startsWith('GET '))).toEqual([]);
    // Only reads were issued, so the stand-in account was never written.
    expect(held(root).versions).toHaveLength(1);
  });
});

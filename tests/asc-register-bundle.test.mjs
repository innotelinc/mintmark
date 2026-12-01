// Reserving a bundle identifier is the one part of registering an app that the
// App Store Connect API can do, so it runs against a stand-in account here: the
// first run reserves it, the second has to issue nothing but a GET, and a refusal
// has to be reported rather than swallowed. The stand-in keeps its state in a
// file, so a second process sees the first run's identifier.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'mobile/scripts/asc-register-bundle.mjs');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

const checkouts = [];
afterEach(() => {
  while (checkouts.length) rmSync(checkouts.pop(), { recursive: true, force: true });
});

/** The stand-in account. `STUB_REFUSE=403` makes the portal refuse identifiers,
 *  which is the answer a key without the identifiers permission gets. */
const STUB = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const LOG = process.env.STUB_LOG;
const STATE_FILE = process.env.STUB_STATE;
const REFUSE = process.env.STUB_REFUSE;
const state = { ids: [], seq: 0 };
if (existsSync(STATE_FILE)) Object.assign(state, JSON.parse(readFileSync(STATE_FILE, 'utf8')));
const reply = (body, status = 200) => {
  writeFileSync(STATE_FILE, JSON.stringify(state));
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  appendFileSync(LOG, method + ' ' + u.pathname + '\\n');

  if (REFUSE) {
    return reply({ errors: [{ status: String(REFUSE), code: 'FORBIDDEN' }] }, Number(REFUSE));
  }
  if (u.pathname === '/v1/bundleIds' && method === 'GET') {
    const wanted = u.searchParams.get('filter[identifier]');
    const rows = state.ids.filter((row) => !wanted || row.attributes.identifier === wanted);
    return reply({ data: rows, links: {} });
  }
  if (u.pathname === '/v1/bundleIds' && method === 'POST') {
    const duplicate = state.ids.some((row) => row.attributes.identifier === body.data.attributes.identifier);
    if (duplicate) return reply({ errors: [{ status: '409', code: 'ENTITY_ERROR.ATTRIBUTE.INVALID' }] }, 409);
    const row = {
      id: 'bid-' + (state.seq += 1),
      type: 'bundleIds',
      attributes: Object.assign({}, body.data.attributes),
    };
    state.ids.push(row);
    return reply({ data: row }, 201);
  }
  return reply({ errors: [{ status: '404', code: 'NOT_FOUND' }] }, 404);
};
`;

function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'asc-register-bundle-'));
  checkouts.push(root);
  mkdirSync(join(root, 'mobile/scripts'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'mobile/scripts/asc-register-bundle.mjs'));
  writeFileSync(join(root, 'stub.mjs'), STUB);
  return root;
}

const statePath = (root) => join(root, 'asc-state.json');
const logPath = (root) => join(root, 'asc-requests.log');
const requests = (root) =>
  existsSync(logPath(root)) ? readFileSync(logPath(root), 'utf8').trim().split('\n').filter(Boolean) : [];
const held = (root) => (existsSync(statePath(root)) ? JSON.parse(readFileSync(statePath(root), 'utf8')) : { ids: [] });

function run(root, ...args) {
  writeFileSync(logPath(root), '');
  return spawnSync(
    process.execPath,
    ['--import', pathToFileURL(join(root, 'stub.mjs')).href, join(root, 'mobile/scripts/asc-register-bundle.mjs'), ...args],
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

describe('reserving a bundle identifier', () => {
  it('reserves it once and finds it on the next run', () => {
    const root = checkout();
    const first = run(root, '--bundle', 'tech.innotel.zapit', '--name', 'ZAPIT');

    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(requests(root)).toEqual(['GET /v1/bundleIds', 'POST /v1/bundleIds']);
    expect(held(root).ids).toHaveLength(1);
    expect(held(root).ids[0].attributes).toEqual({
      identifier: 'tech.innotel.zapit',
      name: 'ZAPIT',
      platform: 'IOS',
    });
    expect(first.stdout).toContain('CREATED');

    const second = run(root, '--bundle', 'tech.innotel.zapit', '--name', 'ZAPIT');
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
    expect(requests(root)).toEqual(['GET /v1/bundleIds']);
    expect(second.stdout).toContain('UNCHANGED');
    expect(held(root).ids).toHaveLength(1);
  });

  it('names the identifier after its last label when no name is given', () => {
    const root = checkout();
    expect(run(root, '--bundle', 'us.innotel.coursemate').status).toBe(0);
    expect(held(root).ids[0].attributes.name).toBe('COURSEMATE');
  });

  it('writes nothing under --plan', () => {
    const root = checkout();
    const plan = run(root, '--bundle', 'tech.innotel.zapit', '--plan');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('WOULD-CREATE');
    expect(requests(root)).toEqual(['GET /v1/bundleIds']);
    // The stand-in writes its state on a read too, so what proves nothing was
    // written is that it holds no identifier.
    expect(held(root).ids).toEqual([]);
  });

  it('reports a refused key and fails only when the run exists to reserve one', () => {
    const root = checkout();
    const soft = run(root, '--bundle', 'tech.innotel.zapit', '--name', 'ZAPIT');
    expect(soft.status).toBe(0); // STUB_REFUSE is not set yet: this one creates.

    const refusing = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(root, 'stub.mjs')).href, join(root, 'mobile/scripts/asc-register-bundle.mjs'), '--bundle', 'tech.innotel.zapit'],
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
          STUB_REFUSE: '403',
        },
      }
    );
    // The release job must not lose its version record over an identifier the key
    // may not reserve, so a refusal without the flag is a reported note.
    expect(refusing.status).toBe(0);
    expect(refusing.stdout).toContain('Certificates, Identifiers & Profiles');

    const strict = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(join(root, 'stub.mjs')).href, join(root, 'mobile/scripts/asc-register-bundle.mjs'), '--bundle', 'tech.innotel.zapit', '--fail-on-refusal'],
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
          STUB_REFUSE: '403',
        },
      }
    );
    expect(strict.status).toBe(1);
  });

  it('treats a universal identifier as already reserved, and a macOS one as unusable', () => {
    // The portal makes new App IDs UNIVERSAL unless asked otherwise; that signs an
    // iOS build, so it is the wanted end state, not a mismatch.
    const root = checkout();
    writeFileSync(
      statePath(root),
      JSON.stringify({
        seq: 1,
        ids: [
          {
            id: 'bid-1',
            type: 'bundleIds',
            attributes: { identifier: 'tech.innotel.zapit', name: 'ZAPIT', platform: 'UNIVERSAL' },
          },
        ],
      })
    );
    const run1 = run(root, '--bundle', 'tech.innotel.zapit');
    expect(run1.status).toBe(0);
    expect(run1.stdout).toContain('UNCHANGED');
    expect(run1.stdout).toContain('covers iOS');
    expect(requests(root)).toEqual(['GET /v1/bundleIds']);

    const mac = checkout();
    writeFileSync(
      statePath(mac),
      JSON.stringify({
        seq: 1,
        ids: [
          {
            id: 'bid-1',
            type: 'bundleIds',
            attributes: { identifier: 'tech.innotel.zapit', name: 'ZAPIT', platform: 'MAC_OS' },
          },
        ],
      })
    );
    const strict = run(mac, '--bundle', 'tech.innotel.zapit', '--fail-on-refusal');
    expect(strict.status).toBe(1);
    expect(strict.stdout).toContain('MAC_OS');
  });

  it('rejects an argument that is not a bundle identifier', () => {
    const root = checkout();
    const bad = run(root, '--bundle', 'not a bundle id');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('is not a bundle identifier');
    expect(requests(root)).toEqual([]);
  });
});

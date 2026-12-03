// asc-version.mjs is the only script that writes to App Store Connect, and a later
// attach is the case where nobody knows the build number in advance: the TestFlight
// run uploaded a build, Apple listed it too late for that run to attach it, and
// store.json still named the build that was on the version before. So the record has
// to follow what Apple holds rather than what a dispatch asked for. These cases read
// the store file back after each run: the build that got attached is the one it
// names, a build Apple already holds is recorded rather than re-attached, a version
// Apple lists nothing VALID for leaves the record alone, and the number-based path
// the TestFlight job uses does not rewrite the file at all.
//
// Nothing here reaches the network: each case gets a stand-in App Store Connect,
// loaded ahead of the script with node's --import, that answers in Apple's shapes and
// remembers the attach it is given in the case's own world file.

import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'mobile/scripts/asc-version.mjs')
const VERSION_ID = '00000000-0000-0000-0000-000000000001'

/** A real P-256 key, so the script's ES256 signing runs for real. */
const PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()

const STUB = `import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.STUB_WORLD;
const world = () => JSON.parse(readFileSync(file, 'utf8'));
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const path = String(url).replace('https://api.appstoreconnect.apple.com', '');
  const state = world();
  const version = {
    type: 'appStoreVersions',
    id: state.versionId,
    attributes: { versionString: state.version, appStoreState: 'PREPARE_FOR_SUBMISSION', platform: 'IOS' },
  };
  const build = (number) => ({
    type: 'builds',
    id: 'build-' + number,
    attributes: {
      version: String(number),
      processingState: state.builds[String(number)] || 'VALID',
      expired: false,
      usesNonExemptEncryption: false,
    },
    relationships: { preReleaseVersion: { data: { type: 'preReleaseVersion', id: 'pre-1' } } },
  });
  if ((init.method || 'GET') === 'PATCH' && path.endsWith('/relationships/build')) {
    const id = JSON.parse(init.body).data.id;
    state.attached = String(id).replace('build-', '');
    writeFileSync(file, JSON.stringify(state, null, 2));
    return json({});
  }
  if (path.includes('/appStoreVersionLocalizations')) {
    return json({
      data: [
        {
          type: 'appStoreVersionLocalizations',
          id: 'localization-1',
          attributes: { locale: 'en-US', whatsNew: state.whatsNew },
        },
      ],
    });
  }
  if (path.includes('include=build')) {
    return json({ data: version, included: state.attached ? [build(state.attached)] : [] });
  }
  if (path.includes('filter[versionString]')) return json({ data: [version] });
  if (path.startsWith('/v1/builds') && path.includes('filter[version]=')) {
    const number = decodeURIComponent(path.match(/filter\\[version\\]=([^&]+)/)[1]);
    return json({ data: state.builds[number] ? [build(number)] : [] });
  }
  if (path.startsWith('/v1/builds')) {
    const numbers = Object.keys(state.builds).sort((a, b) => Number(b) - Number(a));
    return json({
      data: numbers.map(build),
      included: [{ type: 'preReleaseVersion', id: 'pre-1', attributes: { version: state.version } }],
    });
  }
  throw new Error('the stubbed App Store Connect answers nothing for ' + path);
};
`

/** Checkouts made by a case, removed after it. */
const checkouts = []

afterEach(() => {
  while (checkouts.length) rmSync(checkouts.pop(), { recursive: true, force: true })
})

/** The record the script reads: this app's 1.2, naming an older build than the one
 *  Apple is about to be told it holds. */
function fixtureStore() {
  return {
    app: 'Mintmark Appraisal',
    appId: '6834939837',
    bundleId: 'us.inotel.mintmark',
    platform: 'IOS',
    version: '1.2',
    versionId: VERSION_ID,
    build: '15',
    state: 'PREPARE_FOR_SUBMISSION',
    whatsNew: 'Mintmark Pro arrives.',
  }
}

/** A throwaway checkout holding only what the script reads: its own copy, and the
 *  store file it records into. */
function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'asc-version-'))
  checkouts.push(root)
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, 'mobile/scripts'), { recursive: true })
  copyFileSync(SCRIPT, join(root, 'mobile/scripts/asc-version.mjs'))
  writeFileSync(join(root, 'store.json'), `${JSON.stringify(fixtureStore(), null, 2)}\n`)
  return root
}

/** What Apple is said to hold: the builds under the version, each with its processing
 *  state, and the build attached to it. */
function appleHolds({ attached = '16', builds = { 23: 'VALID' } } = {}) {
  return { versionId: VERSION_ID, version: '1.2', attached, builds, whatsNew: 'Mintmark Pro arrives.' }
}

/** Run the script in a checkout against the stand-in API, and read back both what
 *  Apple now holds and what the record now says. */
function run(root, world, env = {}) {
  const stub = join(root, 'asc-stub.mjs')
  const worldFile = join(root, 'world.json')
  writeFileSync(stub, STUB)
  writeFileSync(worldFile, JSON.stringify(world, null, 2))
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(stub).href, join(root, 'mobile/scripts/asc-version.mjs')],
    {
      cwd: join(root, 'mobile'),
      encoding: 'utf8',
      env: {
        ...process.env,
        STUB_WORLD: worldFile,
        ASC_KEY_ID: 'STUBKEY123',
        ASC_ISSUER_ID: '00000000-0000-0000-0000-00000000000a',
        ASC_PRIVATE_KEY: PEM,
        DO_ATTACH: 'true',
        DO_WHATS_NEW: 'false',
        RECORD_BUILD: 'true',
        ...env,
      },
    }
  )
  return {
    result,
    world: JSON.parse(readFileSync(worldFile, 'utf8')),
    store: JSON.parse(readFileSync(join(root, 'store.json'), 'utf8')),
  }
}

describe('recording the build a later attach put on the version', () => {
  it('attaches the newest VALID build and names it in the record', () => {
    const root = checkout()
    // 25 is still processing, so the newest build Apple will take is 24.
    const { result, world, store } = run(
      root,
      appleHolds({ attached: '16', builds: { 23: 'VALID', 24: 'VALID', 25: 'PROCESSING' } }),
      { BUILD_LATEST: 'true' }
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('newest VALID build under 1.2: 24')
    expect(world.attached, 'the stub App Store Connect was never told to attach 24').toBe('24')
    expect(store.build, 'the record still names the build that was there before').toBe('24')
    expect(result.stdout).toContain('store.json now records build 24 on 1.2')
  })

  it('records the build Apple already holds instead of attaching it again', () => {
    const root = checkout()
    const { result, world, store } = run(root, appleHolds({ attached: '23' }), {
      BUILD_LATEST: 'true',
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('build 23 is already attached; nothing to do')
    expect(world.attached).toBe('23')
    // Nothing was written to Apple, but the record was wrong and is now right.
    expect(store.build).toBe('23')
  })

  it('leaves the record alone when Apple lists nothing VALID yet', () => {
    const root = checkout()
    const { result, world, store } = run(
      root,
      appleHolds({ attached: '16', builds: { 25: 'PROCESSING' } }),
      { BUILD_LATEST: 'true' }
    )

    expect(result.status, 'a slow listing is a warning, not a failure').toBe(0)
    expect(result.stdout).toContain('Apple lists no VALID build under 1.2 yet')
    expect(world.attached).toBe('16')
    expect(store.build, 'a version with nothing to attach cannot have changed the record').toBe('15')
  })

  it('does not rewrite the record on the number-based path the TestFlight job uses', () => {
    const root = checkout()
    const { result, world, store } = run(root, appleHolds({ attached: '16' }), {
      BUILD_NUMBER: '23',
      RECORD_BUILD: 'false',
    })

    expect(result.status, result.stderr).toBe(0)
    expect(world.attached).toBe('23')
    expect(store.build).toBe('15')
  })
})

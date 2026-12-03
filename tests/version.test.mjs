// The release a build is for is written in four places — mobile/app.json, the
// shared config the Worker and the site read, store.json, and the TestFlight job's
// marketing_version default — and nothing compared them. A build uploaded under a
// version string App Store Connect does not hold a record for is rejected, and a
// store.json that names another build makes every store-state check describe the
// wrong binary. These cases read all four and fail on the first pair that
// disagrees, so the bump in docs/premium.md is checked rather than remembered.
// The build number is the one exception: the job stamps its run number, not a
// number a file holds, so its case checks the stamping instead of a pair.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8')

const app = JSON.parse(read('mobile/app.json')).expo
const store = JSON.parse(read('store.json'))
const config = read('src/shared/config.ts')
const workflow = read('.github/workflows/mintmark-ios.yml')

/** One `export const NAME = '...'` from the shared config. */
function constant(name) {
  const found = config.match(new RegExp(`export const ${name} = '([^']+)'`))
  expect(found, `src/shared/config.ts has no ${name}`).not.toBeNull()
  return found[1]
}

/** The marketing version is app.json's version without trailing .0 segments:
 *  Apple calls 1.2.0 "1.2", and the TestFlight job stamps that as
 *  CFBundleShortVersionString. */
const marketing = (version) => version.replace(/(\.0)+$/, '')

/** The default of one workflow_dispatch input. */
function inputDefault(name) {
  const block = workflow.match(new RegExp(`^ {6}${name}:\\n(?: {8}.*\\n)+`, 'm'))
  expect(block, `the TestFlight job has no ${name} input`).not.toBeNull()
  const found = block[0].match(/^ +default: (.+)$/m)
  expect(found, `the ${name} input has no default`).not.toBeNull()
  return found[1].replace(/^['"]|['"]$/g, '').trim()
}

/** The value the job falls back to when a manual run gives no input. */
const fallback = workflow.match(/IOS_MARKETING_VERSION: \$\{\{ inputs\.marketing_version \|\| '([^']+)' \}\}/)?.[1]

describe('the release this build is for', () => {
  it('names the same version in app.json and the shared config', () => {
    expect(constant('APP_VERSION'), "APP_VERSION is not app.json's version").toBe(app.version)
  })

  it("names that version's marketing string in store.json", () => {
    expect(store.version, 'store.json names a version this build is not for').toBe(marketing(app.version))
  })

  it('defaults the TestFlight job to the same marketing version', () => {
    expect(inputDefault('marketing_version'), "the job's input default has drifted").toBe(marketing(app.version))
    expect(fallback, "the job's env fallback has drifted").toBe(marketing(app.version))
  })

  it('stamps the same build number in app.json and the shared config', () => {
    expect(constant('APP_BUILD'), "APP_BUILD is not app.json's buildNumber").toBe(app.ios.buildNumber)
  })

  it('stamps the build number the record follows', () => {
    // app.json's buildNumber is not what ships: expo prebuild writes it into
    // Info.plist as a literal and the job overwrites it with its GitHub run number
    // before archiving (the first uploads arrived as build 1 because it did not).
    // So the number App Store Connect holds is one no file here can predict, and
    // store.json's build — written by asc-attach-build.yml after a build is
    // attached — moves on its own, a step ahead of this pair. What has to hold is
    // that the repository ships a build number, that the job still stamps the run
    // number, and that the attach hands that same number to the script, so the
    // record names the build the archive carries rather than another one.
    expect(app.ios.buildNumber, "app.json's buildNumber is not a build number").toMatch(/^\d+$/)
    expect(
      workflow,
      'the TestFlight job no longer stamps CFBundleVersion from its GitHub run number'
    ).toContain('Set :CFBundleVersion $GITHUB_RUN_NUMBER')
    const attach = workflow.slice(workflow.indexOf('name: Attach the build to the App Store version'))
    expect(attach, 'the workflow has no attach step').not.toBe('')
    expect(
      attach,
      'the attach no longer hands the run number to asc-version.mjs, so store.json could record another build'
    ).toMatch(/BUILD_NUMBER: \$\{\{ github\.run_number \}\}/)
  })
})

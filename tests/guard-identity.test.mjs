// The attribution policy has a content half (commit messages, added lines) and
// an identity half: a commit is stamped with an author and committer address,
// and a client whose user.email holds a typo (dhunter@inotel.us) puts a
// stranger's address on every commit it makes. No message or diff rule can see
// that, so these cases run the real commit-msg hook with
// GIT_AUTHOR_EMAIL/GIT_COMMITTER_EMAIL set and prove the typo'd address is
// blocked while the addresses Darnel actually commits under still pass.

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterAll, describe, expect, it } from 'vitest'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const execFileAsync = promisify(execFile)

const TYPO = 'dhunter@inotel.us'
const ALLOWED = '68697450+innotelinc@users.noreply.github.com'

const workDir = mkdtempSync(join(tmpdir(), 'guard-identity-'))
const msgFile = join(workDir, 'COMMIT_EDITMSG')
writeFileSync(msgFile, 'Record the build Apple attached\n\nNo attribution here.\n')
afterAll(() => rmSync(workDir, { recursive: true, force: true }))

/** Run the commit-msg hook with the given author/committer addresses. */
async function commitMsg({ author, committer = author }) {
  try {
    const { stdout, stderr } = await execFileAsync('bash', [join('.githooks', 'commit-msg'), msgFile], {
      cwd: ROOT,
      // Names too: a CI runner has no user.name, and `git var` refuses an
      // identity with an empty name before there is an address to judge.
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Darnel Hunter',
        GIT_COMMITTER_NAME: 'Darnel Hunter',
        GIT_AUTHOR_EMAIL: author,
        GIT_COMMITTER_EMAIL: committer,
      },
    })
    return { code: 0, output: `${stdout}${stderr}` }
  } catch (error) {
    return { code: error.code, output: `${error.stdout}${error.stderr}` }
  }
}

describe('commit-msg identity gate', () => {
  it("blocks a typo'd author address", async () => {
    const { code, output } = await commitMsg({ author: TYPO })
    expect(code).toBe(1)
    expect(output).toMatch(/identity not allowlisted: dhunter@inotel\.us/)
    expect(output).toMatch(/commit blocked/)
  })

  it("blocks a typo'd committer address even when the author is allowlisted", async () => {
    const { code, output } = await commitMsg({ author: ALLOWED, committer: TYPO })
    expect(code).toBe(1)
    expect(output).toMatch(/identity not allowlisted: dhunter@inotel\.us/)
  })

  it('accepts the addresses Darnel commits under', async () => {
    await expect(commitMsg({ author: ALLOWED })).resolves.toMatchObject({ code: 0 })
    await expect(commitMsg({ author: 'dhunter@innotel.us' })).resolves.toMatchObject({ code: 0 })
    await expect(commitMsg({ author: 'darnelhunter@gmail.com' })).resolves.toMatchObject({ code: 0 })
  })
})

# Mintmark for iOS

The native app: photograph the front of a coin, get its identification, grade
and collector-market value range. It talks to the Worker in the repository root
(`/api/*`) and holds no gateway key — the key stays on the server.

## Run it locally

```sh
cd mobile
npm install
npx expo start          # scan the QR with Expo Go, or press i for a simulator
```

The app needs the Worker's address. Either set `EXPO_PUBLIC_API_URL` in
`mobile/.env` (see `.env.example`), or leave it empty and paste the address on
the first screen — it is stored on the device.

## TestFlight, from GitHub

No Mac and no EAS account: `.github/workflows/mintmark-ios.yml` runs on a macOS
runner, generates the Xcode project, archives it, and uploads the `.ipa` to
TestFlight with the App Store Connect API key. The same run then attaches that
build to the App Store version for the marketing version it stamped, so a build
cannot sit in TestFlight while `store.json` claims the version carries it.
Nothing is submitted for review.

Bundle id: **us.inotel.mintmark**. It is fixed once the App Store Connect app
record exists, so change it in `app.json` before the first upload if you want
another one.

### 1. One-time, in App Store Connect and Apple Developer

1. **Create the app record.** App Store Connect → Apps → **+** → New App.
   Platform **iOS**, name **Mintmark**, bundle ID **us.inotel.mintmark** (register
   it first under Certificates, Identifiers & Profiles → Identifiers if it is not
   listed), SKU `mintmark`. The upload is rejected without this record.
2. **API key.** Users and Access → Integrations → App Store Connect API → **+**
   (a **Team Key**, not an individual one — individual keys cannot use the
   provisioning endpoints). Name it `mintmark-ci` and give it the **Admin**
   role: only the Account Holder and Admin can create a distribution
   certificate, so an App Manager key authenticates but fails at the archive.
   Copy the **Issuer ID** from above the table, note the **Key ID** in the row,
   and click **Download API Key** — it cannot be downloaded twice.
3. **Team ID.** Apple Developer → Membership → Team ID (10 characters).
4. **The distribution certificate.** Do not make a new one in the portal. Apple
   caps how many a team may hold, and signing with automatic signing on a fresh
   runner used to mint one per archive until 1.2's first build failed with
   "Choose a certificate to revoke". The workflow imports the estate's existing
   Apple Distribution identity instead — the same `.p12` sage signs with, held as
   a base64 secret. GitHub never shows a stored secret, so it cannot be copied by
   hand; set it from your copy of the file, or run sage's copy workflow (this
   repository's `scripts/apple-secrets-copy.yml` is the source of it).

That is all the Apple setup. The API key drives the portal and the upload; the
imported certificate signs the archive, so no run mints a certificate and the
team's cap stays where it is.

**The certificate cap.** An archive that signs with automatic signing and no
private key in its keychain mints a fresh certificate on every run, and App
Store Connect caps how many certificates a team may hold — at the cap the
archive fails with "Choose a certificate to revoke". That is why step 4 imports
the estate's `.p12` instead of letting the portal supply one. If the cap is ever
reached, `innotelinc/sage`'s **iOS certificate cleanup** workflow
(`ios-cert-cleanup.yml`) frees the slots: it keeps the newest certificate of
each type and revokes the rest, daily on its 06:17 UTC schedule. Reaching the
cap once cost 1.2's first archive a failed run and 15 stale development
certificates revoked before build 16 would sign.

### 2. Add the secrets and the API origin to the repository

The same names the estate already uses for Sage:

```sh
gh secret set APPLE_TEAM_ID     --body "TEAMID"
gh secret set ASC_KEY_ID        --body "KEYID"
gh secret set ASC_ISSUER_ID     --body "ISSUER-UUID"
gh secret set ASC_PRIVATE_KEY   < AuthKey_XXXXXXXXXX.p8

# The estate's Apple Distribution identity, base64-encoded, and its password.
# macOS: base64 -i distribution.p12 -o distribution.p12.b64
base64 distribution.p12 > distribution.p12.b64
gh secret set IOS_DIST_P12          < distribution.p12.b64
gh secret set IOS_DIST_P12_PASSWORD --body "P12-PASSWORD"
rm distribution.p12.b64

gh variable set MINTMARK_API_URL --body "https://mint.innotel.tech"
```

`MINTMARK_API_URL` is **`https://mint.innotel.tech`** — the live origin the
web app already serves from. This deployment is not on `*.workers.dev`: the
Worker runs from the compose stack in `compose.selfhost.yml` on
`192.168.1.113:8930`, and the estate's NPM edge fronts it on proxy host 325
with the Let's Encrypt certificate for `mint.innotel.tech` (RUNBOOK.md,
docs/stack.md). There is no `workers.dev` address for this app to use — a
`*.workers.dev` URL reaches no part of this deployment, and no such
placeholder is left in the repository. The same origin is pinned in
`src/worker/http.ts` (`PUBLIC_ORIGINS`), in `mintmark-screenshots.yml`, and in
`SCREENSHOTS.md`, which is why TestFlight builds and the App Store screenshots
talk to the same server.

It must be a live `https` origin, written as a bare origin — no trailing slash,
no `/api`, no path: the address is compiled into the app and the workflow checks
both the scheme and that the value reached `main.jsbundle`. If it is unset the
build still runs and uploads, and testers are asked for a server address on
first launch — which is how to get a build onto TestFlight before the Worker is
deployed. A build pointed at the wrong server is recoverable without a rebuild:
the app's Admin screen overrides it on the device.

### 3. Build

Actions → **Mintmark iOS TestFlight** → Run workflow, or push a tag:

```sh
git tag mintmark-ios-v0.1.0 && git push origin mintmark-ios-v0.1.0
```

The build shows up in TestFlight once Apple processes it (usually a few
minutes). Add yourself to an internal testing group, then install through the
TestFlight app. The archive and `.ipa` are kept as a workflow artifact for 14
days.

`marketing_version` (default `1.2`) sets `CFBundleShortVersionString`;
`CFBundleVersion` is the GitHub run number, so every run supersedes the last.

### What the workflow does

`expo prebuild` writes `ios/` from `app.json` (bundle id, permissions, icon),
`pod install` resolves the native modules, and `xcodebuild archive` signs with
the imported Apple Distribution certificate, asking the portal only for an App
Store profile (profiles are not capped; certificates are, so nothing is minted).
Both the archive and the exported `.ipa` are checked to be distribution signed,
then `-exportArchive` produces the `.ipa`,
and `altool --upload-app` uploads it. The key is checked to parse as an EC
private key before the build starts, and the finished bundle is checked for the
icon, the JS bundle, the camera permission, the baked API origin and an **Apple
Distribution** signature, so a build that Apple would reject fails in minutes
instead of after a long upload.

## Where things are

- `App.tsx`: the tab shell (Appraise, Collection, Settings) and the Admin route.
- `src/screens/Capture.tsx`: camera or library, then the appraise call.
- `src/screens/AppraisalScreen.tsx`: value card, grade scale, drivers, checks,
  red flags, delete.
- `src/api.ts`: the `/api` client, React Query hooks and the stored server
  address. `src/photo.ts`: camera permissions and the downscale to JPEG data
  URLs under 2 MB. `src/types.ts`: a mirror of `src/shared/types.ts`.
- `scripts/make-icon.mjs`: regenerates `assets/icon.png` with no image tools.

## Notes

- The app has no accounts: the collection is scoped by the server's hash of the
  device's IP address, exactly like the web app. TestFlight testers on the same
  network share a collection.
- `ITSAppUsesNonExemptEncryption` is `false`, so uploads skip the compliance
  question.

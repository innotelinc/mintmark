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
TestFlight with the App Store Connect API key.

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

That is all the Apple setup: the API key signs the archive and the upload. Xcode
generates the distribution certificate and the App Store profile on the runner
from the key, so there is no certificate to export, password to remember, or
`.p12` to carry between repositories.

### 2. Add the secrets and the API origin to the repository

The same names the estate already uses for Sage:

```sh
gh secret set APPLE_TEAM_ID     --body "TEAMID"
gh secret set ASC_KEY_ID        --body "KEYID"
gh secret set ASC_ISSUER_ID     --body "ISSUER-UUID"
gh secret set ASC_PRIVATE_KEY   < AuthKey_XXXXXXXXXX.p8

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
`pod install` resolves the native modules, `xcodebuild archive` signs through the
API key (automatic signing: the portal hands back a distribution certificate and
profile, which the run reuses next time), `-exportArchive` produces the `.ipa`,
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

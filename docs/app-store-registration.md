# Registering the estate's apps in App Store Connect

What exists today, what is blocked, and what only an Account Holder can do. This
is a status page, not a claim: no App Store Connect record is described here as
existing unless the run that created it does.

## Where each app stands

| App | Repository | Bundle id | Icon | App Store Connect record |
| --- | --- | --- | --- | --- |
| Mintmark | `innotelinc/mintmark` | `us.inotel.mintmark` | `brand/app-icons/mintmark` (the app's own asset catalog) | app `6834939837`; 1.2 version record `55246d4a-5ea9-4138-b96d-e08e387687a8` in `PREPARE_FOR_SUBMISSION`, with the two Pro subscriptions |
| ZAPIT | `innotelinc/zapit` | `tech.innotel.zapit` | `brand/app-icons/zapit`, and `zapit/public/icon.svg` that `mobile/build.mjs` renders into the catalog | identifier reserved (`9DXS5KG7U3`, UNIVERSAL); app `6840253238` "ZAPIT File Transfer"; 1.0 `49b51570-736a-4372-bc22-2a9015cf68c2` in `PREPARE_FOR_SUBMISSION`; copy in `zapit/store.json` |
| CourseMate | `innotelinc/coursemate-ios` (released from `innotelinc/coursemate`) | `us.innotel.coursemate` | `brand/app-icons/coursemate`, installed in `CourseMate/Assets.xcassets/AppIcon.appiconset` | identifier reserved (`FJ8GT34M7C`, UNIVERSAL); app `6829340734` "CourseMate for iOS", renamed from "COURSEMATE Buddy" by the release job because plain `CourseMate` is held by another developer; 1.0 `e33a9aef-1fac-4e91-aacc-49e10d704f45` in `PREPARE_FOR_SUBMISSION`; copy in `coursemate/store.json`, written rather than transcribed |
| KAIRO | `innotelinc/workflow` (KAIRO Human Capital) | not chosen | `brand/app-icons/kairo` | none |
| TELNO | `innotelinc/telno` | not chosen | `brand/app-icons/telno` | none |
| INNOTEL | no repository of its own | not chosen | `brand/app-icons/innotel` | none |
| ASTERISK | `innotelinc/asterisk-console` | not chosen | `brand/app-icons/asterisk` | none |

## What cannot be done from here

**An app record cannot be created through the API.** `POST /v1/apps` does not
exist, and Apple's documentation is explicit that the first record for a bundle id
is made in App Store Connect by a user with the Admin or Account Holder role. No
amount of key or workflow changes that. Every row above with "none" is waiting on
that one UI step, done once per app by whoever holds the account.

**The bundle id itself can be registered, and is.** `POST /v1/bundleIds` is a real
endpoint, so `mobile/scripts/asc-register-bundle.mjs` reserves an identifier with
the same key the release job uses:

```sh
gh workflow run asc-register-bundle.yml -R innotelinc/mintmark --ref main \
  -f bundle_id=tech.innotel.zapit -f bundle_name=ZAPIT
```

It looks the identifier up first, so a rerun writes nothing, and the release job
runs it from `store.json`'s `bundleId` before creating any record. ZAPIT's was
reserved this way and reads back as `9DXS5KG7U3 "ZAPIT", UNIVERSAL` — the portal
makes new App IDs universal, which signs an iOS build exactly like an iOS one.
Only an app with an Xcode project is worth reserving, so nothing else has been —
and CourseMate's release job then reserved `us.innotel.coursemate`, which reads
back as `FJ8GT34M7C "COURSEMATE", UNIVERSAL`, reported by the run as `UNCHANGED`.

**Only ZAPIT had listing copy to transcribe.** Its `mobile/APP-STORE-LISTING.md`
holds the listing and the privacy answers, so `zapit/store.json` is that document,
unrewritten. CourseMate had no listing — `coursemate-ios` carried `README.md`,
`web/landing/index.html` and `docs/release.md`, and `innotelinc/coursemate` only
`docs/stack.md` — so `coursemate/store.json` was written from that material, and
`coursemate-ios` now carries `docs/APP-STORE-LISTING.md` holding the same subtitle,
keywords, promotional text and description. That page says on its face that the
copy was written rather than transcribed, and needs an owner's read before a
release writes it at Apple. KAIRO, TELNO, ASTERISK and INNOTEL
have no App Store copy at all, only web pages selling a web product, so no store
file was invented for them. Mintmark's is the repository's own `store.json` at
the root, and it is the only one with a generated listing block behind it.

**Four of them have no iOS app to register.** `telno` and `asterisk-console` are
web control planes with no Xcode project; KAIRO's console lives in
`innotelinc/workflow` and has none either; there is no `innotel` app repository at
all. An App Store record needs a bundle id an archive can be uploaded against, so
these need a shell (Capacitor or SwiftUI) before a record means anything.

## The steps, once per app

1. Register the bundle id — in the developer portal, or with `POST /v1/bundleIds`
   for an app that already has a project.
2. Create the app record in App Store Connect: name, primary language, bundle id,
   SKU. Account Holder or Admin only.
3. Fill the app information page: subtitle, category, content rights, privacy
   policy URL.
4. Add the version and paste its copy. `mobile/scripts/asc-create-release.mjs
   --store <app>/store.json` does this from a store file, and creates the version,
   its `en-US` localization and, when the file has a `subscriptions` array, the
   products with their copy, price and availability. ZAPIT's file is
   `zapit/store.json`, transcribed from its listing copy, so that job can be
   dispatched for it now: `-f store=zapit/store.json -f dry_run=true` plans the
   version and its copy without touching App Store Connect. A plan needs no
   `appId`: the job asks Apple for the app by the file's `bundleId`
   (`GET /v1/apps?filter[bundleId]=`) and reports it as `FOUND`, so the portal
   click that creates a record is the last step and no id has to be pasted back.
   Both files are past that point: a write run filled each `en-US` description,
   keywords and promotional text — App Store Connect held none of the three, so
   nothing was replaced — and a fresh plan now reports `UNCHANGED version copy: en-US
   localization — 3 fields match store.json`. `-f diff_copy=true` prints the copy
   field by field, what Apple holds and what would replace it, and writes nothing;
   it is the check to run before any later write that would overwrite copy.

   The job also applies the store file's `app` to the App Store name, which Apple
   keeps on the app information's `en-US` localization, not on the app resource.
   That name is `CourseMate for iOS`, and a write run applied it: the record Apple
   created as `COURSEMATE Buddy` now reads `CourseMate for iOS`, and a plan reports
   `UNCHANGED app name: en-US "CourseMate for iOS"`. The suffixed name is not a
   preference — Apple refuses plain `CourseMate` with 409
   `ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE.DIFFERENT_ACCOUNT`, the name being used
   by a different developer — and the run reports such a refusal as `differs` with
   the two ways out: choose a name Apple will take, in the store file and its listing
   document, or file a trademark claim. CourseMate's file is `coursemate/store.json`
   and runs the same way (`-f store=coursemate/store.json -f dry_run=true`).
5. Attach a build from TestFlight, set the 1024 icon (already drawn, below), answer
   the privacy questions, write the App Review notes, and submit deliberately.
   CourseMate's file is signed and uploaded by `innotelinc/coursemate`'s
   `ios-release.yml`, where the App Store Connect key and `SIGNING_P12` live;
   `coursemate-ios`'s own `release.yml` exits green without building when its
   secrets are missing, so dispatch the server repository.

## The icons

One generator draws all of them, with no image dependency:

```sh
node scripts/make-product-icons.mjs                     # brand/app-icons/<app>/icon-1024.png
node scripts/make-product-icons.mjs --render zapit 40 p # one size of one app, for a catalog
```

Each is 1024×1024, 8-bit RGB, no alpha, which is what App Store Connect requires.
Every app's glyph and palette comes from what that app does — a bolt that zaps and
leaves nothing, a dial with an attendance tick, a desk phone with its voice going
out, the estate mesh, the PBX star, a cap with a tassel — rather than one shared
mark.

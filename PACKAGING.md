# dbloon macOS Packaging & Release Guide

dbloon is a macOS-only Tauri v2 application. This guide covers building the
release `.app` and `.dmg`, local/ad-hoc signing, Apple Developer ID signing and
notarization, and Gatekeeper troubleshooting.

## Bundle configuration

`src-tauri/tauri.conf.json` contains the release bundle settings:

| Setting | Value |
|---|---|
| Product name | `dbloon` |
| Version | `0.1.1` |
| Bundle identifier | `com.dbloon.app` |
| Minimum macOS | `11.0` (`LSMinimumSystemVersion`) |
| Category | `public.app-category.developer-tools` (`LSApplicationCategoryType`) |
| Bundle targets | `app`, `dmg` |
| Icons | `icons/32x32.png`, `icons/128x128.png`, `icons/128x128@2x.png`, `icons/icon.icns` |
| Hardened runtime | Tauri default (`true`) |

Notes:

- The bundle identifier intentionally matches the existing Keychain service
  name and app-config directory (`~/Library/Application Support/com.dbloon.app`)
  so saved connections, query history, and Keychain passwords remain readable.
  Tauri prints a warning because the identifier ends with `.app`; if you change
  it for a public release, migrate the old app-config directory and Keychain
  service name first.
- The icon set was generated from the source asset `src-tauri/app-icon.png`
  (keep this file in place for future regeneration) with:

  ```bash
  npx tauri icon src-tauri/app-icon.png
  ```

  Only the desktop icon assets used by the bundle are kept in
  `src-tauri/icons/`: `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.png`,
  and `icon.icns`.
- `window-state.json` (size, position, maximized state) is stored alongside
  `connections.json` and `history.db` in the app-config directory.

## Prerequisites

- macOS 11+ on Apple Silicon or Intel (universal builds require both Rust
  targets: `rustup target add aarch64-apple-darwin x86_64-apple-darwin`).
- Xcode Command Line Tools (`xcode-select --install`) for `codesign`,
  `hdiutil`, `xcrun`, and `iconutil`.
- Rust toolchain per `.mise.toml` (`rust 1.99.0`, minimum supported 1.99).
- Node.js + npm; run `npm install` once.

## Building the app and DMG

Release build (default for distribution):

```bash
npx tauri build
```

Debug build (useful for local smoke tests and unsigned CI builds):

```bash
npx tauri build --debug --no-sign
```

Build only the `.app` or only the `.dmg`:

```bash
npx tauri build --bundles app
npx tauri build --bundles dmg
```

Artifacts are written under the Cargo target directory:

```text
# Release
src-tauri/target/release/bundle/macos/dbloon.app
src-tauri/target/release/bundle/dmg/dbloon_0.1.1_<arch>.dmg

# Debug
src-tauri/target/debug/bundle/macos/dbloon.app
src-tauri/target/debug/bundle/dmg/dbloon_0.1.1_<arch>.dmg
```

`npx tauri build` runs `npm run build` (`tsc --noEmit && vite build`) first,
compiles the Rust binary, assembles `dbloon.app` with `Info.plist` and the
`.icns` icon, and creates the compressed DMG with `bundle_dmg.sh` / `hdiutil`.

Verify the bundle metadata:

```bash
plutil -p src-tauri/target/debug/bundle/macos/dbloon.app/Contents/Info.plist
```

Expected keys include `CFBundleIdentifier = com.dbloon.app`,
`LSMinimumSystemVersion = 11.0`, `LSApplicationCategoryType =
public.app-category.developer-tools`, and `CFBundleIconFile = icon.icns`.

### Example debug build output

Without an Apple signing identity installed (`security find-identity -v -p
codesigning` reports no valid identities), the debug bundle can be built with
`npx tauri build --debug` (an ad-hoc linker signature is produced; `--no-sign`
also works for local CI):

```text
$ npx tauri build --debug
npm notice run dbloon@0.1.1 npx
npm notice run 'tauri' build --debug
        Info Looking up installed tauri packages to check mismatched versions...
        Warn The bundle identifier "com.dbloon.app" set in `"tauri.conf.json" identifier` ends with `.app`. This is not recommended because it conflicts with the application bundle extension on macOS.
     Running beforeBuildCommand `npm run build`
npm notice run dbloon@0.1.1 build
npm notice run tsc --noEmit && vite build
vite v8.4.6 building client environment for production...
transforming...
✓ 87 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.39 kB │ gzip:   0.26 kB
dist/assets/index-C62oLw1E.css   33.84 kB │ gzip:   7.17 kB
dist/assets/index-C0rGv0ia.js   773.50 kB │ gzip: 243.62 kB

✓ built in 165ms
    Blocking waiting for file lock on build directory
   Compiling objc2-exception-helper v0.1.1
   Compiling ring v0.17.14
   Compiling libsqlite3-sys v0.41.0
   Compiling objc2 v0.6.5
   Compiling objc2-core-foundation v0.3.2
   Compiling block2 v0.6.2
   Compiling dispatch2 v0.3.1
   Compiling objc2-foundation v0.3.2
   Compiling objc2-system-configuration v0.3.2
   Compiling rustls v0.23.49
   Compiling whoami v2.1.3
   Compiling tokio-postgres v0.7.19
   Compiling rustls-webpki v0.103.17
   Compiling rusqlite v0.44.0
   Compiling objc2-uniform-type-identifiers v0.3.2
   Compiling objc2-quartz-core v0.3.2
   Compiling tokio-rustls v0.26.6
   Compiling objc2-app-kit v0.3.2
   Compiling tokio-postgres-rustls v0.14.0
   Compiling objc2-web-kit v0.3.2
   Compiling tao v0.38.0
   Compiling window-vibrancy v0.8.1
   Compiling muda v0.22.3
   Compiling rfd v0.18.0
   Compiling wry v0.58.2
   Compiling tauri-runtime v2.13.1
   Compiling tauri-runtime-wry v2.14.0
   Compiling tauri v2.13.1
   Compiling tauri-plugin-fs v2.8.0
   Compiling tauri-plugin-dialog v2.9.0
   Compiling dbloon v0.1.1 (/path/to/dbloon/src-tauri)
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 18.97s
       Built application at: /path/to/dbloon/src-tauri/target/debug/dbloon
    Bundling dbloon.app (/path/to/dbloon/src-tauri/target/debug/bundle/macos/dbloon.app)
    Bundling dbloon_0.1.1_aarch64.dmg (/path/to/dbloon/src-tauri/target/debug/bundle/dmg/dbloon_0.1.1_aarch64.dmg)
     Running bundle_dmg.sh
    Finished 2 bundles at:
        /path/to/dbloon/src-tauri/target/debug/bundle/macos/dbloon.app (48.97 MiB)
        /path/to/dbloon/src-tauri/target/debug/bundle/dmg/dbloon_0.1.1_aarch64.dmg (14.36 MiB)
```

A release build with `npx tauri build` produces the same bundle
layout under `src-tauri/target/release/bundle/` (the release Rust compile is
the slow part; no signing identity is required).

## Code signing

### Ad-hoc signing (local development only)

Ad-hoc signing (`codesign -s -`) binds the bundle metadata but is **not**
trusted by Gatekeeper on other Macs and cannot be notarized.

If you build with `--no-sign`, sign the `.app` manually after building:

```bash
codesign --force --deep --sign - \
  src-tauri/target/debug/bundle/macos/dbloon.app
codesign --verify --deep --strict --verbose=2 \
  src-tauri/target/debug/bundle/macos/dbloon.app
```

For local testing of an unsigned/ad-hoc bundle under quarantine:

```bash
xattr -dr com.apple.quarantine /Applications/dbloon.app
open /Applications/dbloon.app
```

Notes:

- `--deep` is acceptable for ad-hoc local checks, but Apple recommends signing
  nested code/entitlements explicitly for distribution.
- On ad-hoc signed development builds, macOS may prompt for Keychain access on
  the first PostgreSQL password read after a rebuild because the binary's code
  signature/ACL no longer matches the existing Keychain item. Grant "Always
  Allow" for local development or use a Developer ID-signed build for release.
- This is why `npm run tauri dev`/debug builds may prompt more than signed
  releases.

### Apple Developer ID signing (distribution)

Requires a paid Apple Developer Program membership and a **Developer ID
Application** certificate imported into the login keychain. Verify it is
visible:

```bash
security find-identity -v -p codesigning
# 1) <HASH> "Developer ID Application: Your Name (TEAMID)"
```

Tauri automatically signs the app (and DMG) during `npx tauri build` using the
identity selected by:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
npx tauri build
```

Alternatively set `bundle.macOS.signingIdentity` in a local/CI config override
(for example `tauri.release.conf.json` passed with `npx tauri build --config`).
Keep certificate identities and passwords in CI secrets, never in the repo.

Tauri signs with hardened runtime enabled. If your build needs additional
entitlements (for example a custom Keychain access group or JIT), add an
entitlements plist and point `bundle.macOS.entitlements` at it. Verify:

```bash
codesign --verify --deep --strict --verbose=2 \
  src-tauri/target/release/bundle/macos/dbloon.app
codesign -dv --verbose=4 \
  src-tauri/target/release/bundle/macos/dbloon.app
```

The DMG is signed by Tauri when a signing identity is configured. You can
verify it with `codesign -dv --verbose=4 <path>.dmg` after building.

## Notarization

Apple notarization requires a Developer ID-signed app and one of the following
credential sets. Tauri CLI (via `xcrun notarytool`) submits and staples
automatically during `npx tauri build` when these environment variables are
present:

### Apple ID + app-specific password

```bash
export APPLE_ID="developer@example.com"
export APPLE_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # app-specific password
export APPLE_TEAM_ID="TEAMID"
npx tauri build
```

### App Store Connect API key (preferred for CI)

```bash
export APPLE_API_ISSUER="<issuer-uuid>"
export APPLE_API_KEY="<key-id>"
export APPLE_API_KEY_PATH="$HOME/.private_keys/AuthKey_<key-id>.p8"
npx tauri build
```

Tauri signs the `.app`, submits it to Apple's notary service, waits for the
result, and staples the ticket to the `.app` (and DMG). If you need to return
immediately on a first-time CI job, `npx tauri build --skip-stapling` skips
waiting/stapling; staple afterward with `xcrun stapler staple`.

### Manual fallback

```bash
# Create a zip of the signed app and submit
ditto -c -k --keepParent dbloon.app dbloon-notarize.zip
xcrun notarytool submit dbloon-notarize.zip \
  --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
  --wait

# Staple the ticket to the app and DMG
xcrun stapler staple dbloon.app
xcrun stapler validate dbloon.app
xcrun stapler staple dbloon_0.1.1_<arch>.dmg
xcrun stapler validate dbloon_0.1.1_<arch>.dmg
```

Verify Gatekeeper acceptance on a clean machine/account:

```bash
spctl --assess --type execute --verbose=4 /Applications/dbloon.app
# accepted
```

## Automated Releases (GitHub Actions)

`.github/workflows/release.yml` builds and publishes macOS artifacts when a
semver tag is pushed:

```bash
git tag vX.Y.Z && git push origin vX.Y.Z
```

Keep the version in sync in `package.json`, `src-tauri/tauri.conf.json`, and
`src-tauri/Cargo.toml` before tagging: the workflow fails if those three
disagree and emits a warning if the `v*` tag does not match the project
version. You can also run the workflow manually from the Actions tab
(`workflow_dispatch`) with an optional `tag_name` (defaults to
`v<package.json version>`) and `prerelease` boolean.

The workflow builds on `macos-latest` for Apple Silicon
(`aarch64-apple-darwin`) with the pinned Rust toolchain from `.mise.toml`,
Node 22, and Rust/npm caches. It runs `npx tauri build` and publishes a GitHub
Release with generated release notes containing:

- `dbloon_<version>_aarch64.dmg`
- `dbloon_<version>_aarch64.app.tar.gz`
- `SHA256SUMS.txt` (SHA-256 checksums for all uploaded artifacts)

Apple Silicon-only keeps CI fast; Intel or universal builds can be added by
installing `x86_64-apple-darwin` as well and using a `universal-apple-darwin`
target (or an x86_64 matrix entry), at the cost of a longer build.

### Optional signing and notarization secrets

When signing secrets are absent, the workflow falls back to an unsigned/ad-hoc
`--no-sign` DMG and adds a Gatekeeper quarantine note to the release body.
Unsigned CI builds still work out of the box for initial public releases. To
enable full Developer ID signing and notarization, configure these repository
secrets:

| Secret | Purpose |
|---|---|
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application `.p12` (`base64 < cert.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | Password for the `.p12` |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | Apple ID email (notarization via Apple ID) |
| `APPLE_PASSWORD` | App-specific password |
| `APPLE_TEAM_ID` | Apple Developer Team ID |

For CI, App Store Connect API key notarization is preferred. Configure these
instead of the Apple ID trio:

| Secret | Purpose |
|---|---|
| `APPLE_API_ISSUER` | App Store Connect API issuer UUID |
| `APPLE_API_KEY` | API key ID |
| `APPLE_API_KEY_P8` | Contents of `AuthKey_<key-id>.p8` (the workflow writes it to a temporary file and sets `APPLE_API_KEY_PATH`) |

If only some signing secrets are set, the workflow warns and builds unsigned
instead of failing. Unsigned builds require users to clear Gatekeeper
quarantine after installing:

```bash
xattr -dr com.apple.quarantine /Applications/dbloon.app
```

## Gatekeeper troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "dbloon is damaged and can't be opened. You should move it to the Trash." | Downloaded unsigned/ad-hoc build with quarantine attribute, or quarantined DMG copy | For local testing only: `xattr -dr com.apple.quarantine /Applications/dbloon.app`. For distribution, ship Developer ID-signed + notarized builds. |
| "dbloon cannot be opened because the developer cannot be verified." | App is unsigned/ad-hoc or not notarized | Right-click → Open once on the local Mac, or `xattr -dr com.apple.quarantine` for local builds. Production users need Developer ID + notarization. |
| `spctl` says `rejected` with `source=no usable signature` | Build used `--no-sign` or no signing identity was found | Confirm `security find-identity -v -p codesigning` shows a valid Developer ID Application cert and `APPLE_SIGNING_IDENTITY` is set; rebuild. |
| `codesign --verify` fails with "code object is not signed at all" / "resource envelope is obsolete" | Bundle was copied or modified after signing, or `--no-sign` was used | Rebuild with signing, rebuild the DMG, and do not modify files inside `.app` after signing. |
| Notarization rejects with `The executable does not have the hardened runtime enabled` | Hardened runtime disabled in config | Ensure `bundle.macOS.hardenedRuntime` is not `false` (default `true`). |
| App launches but Keychain prompts after every rebuild | Ad-hoc/debug signature changes on each build | Expected for dev builds; use a stable Developer ID signing identity or click Always Allow. |
| `The bundle identifier ... ends with .app` warning | Tauri warns that `.app` conflicts with the bundle extension | Keep for v0.1 data compatibility or change the identifier and migrate `~/Library/Application Support/com.dbloon.app` and Keychain service `com.dbloon.app` together. |

Useful diagnostics:

```bash
codesign -dv --verbose=4 /Applications/dbloon.app
codesign --verify --deep --strict --verbose=2 /Applications/dbloon.app
spctl --assess --type execute --verbose=4 /Applications/dbloon.app
xattr -l /Applications/dbloon.app
xcrun notarytool log <submission-id> --apple-id ... --password ... --team-id ...
```

# Mobile release — runbook

## iOS toolchain: Xcode 26 until the app adopts UIScene (SHO-730)

**The release is built with the newest Xcode 26.x / iOS 26 SDK.** Apple accepts
the iOS 26 SDK until April 2027.

Why: 2.7.6 (build 1025) and 2.7.7 (build 1028) were built on the `xcode-27`
runner with Xcode 27 / the iOS 27 SDK while the app still uses the app-delegate
window instead of the UIScene lifecycle. UIKit traps at launch on iOS 27 in
`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption` (~5 s after
launch, before JS or Sentry start). Every iOS 27 user crashed; builds from
Xcode 26 (2.7.5 and earlier) run fine on iOS 27.

### One place picks the toolchain

`scripts/ci/select-release-xcode.sh` selects the newest Xcode 26.x from
`/Applications`, runs `xcode-select`, exports `DEVELOPER_DIR`, and prints the
chosen Xcode and iOS SDK plus `expected_dtsdk` (`iphoneos<SDK version>`) and
`expected_dtxcode_major`.

- `ios.yml` (`build` job, on `macos-latest`) runs it before prebuild, and its
  **Read IPA identity** step fails the build unless the IPA's `DTSDKName`
  equals `expected_dtsdk` and the leading digits of `DTXcode` equal the selected
  Xcode major. A 27-SDK IPA cannot reach TestFlight again.
- `native-smoke.yml` (iOS lane) runs the same script, so the gate that launches
  the binary compiles with the toolchain that ships. It boots an iPhone on the
  **newest available iOS runtime** and, before Maestro, **cold-launches** the app,
  waits 20 s, and fails on a dead process or any
  `~/Library/Logs/DiagnosticReports/Shogo-*.ips` (the report is printed and
  uploaded).

Do not pin either workflow to another runner or add a second Xcode-picking
step. `RELEASE_XCODE_MAJOR` overrides the required major; it exists for the
throwaway proof run (build and launch on Xcode 27 + an iOS 27 sim and watch the
lane go red) — remove it from any workflow before merging.

### When the UIScene follow-up lands

1. Adopt the UIScene lifecycle (Expo 57 ships `ExpoAppSceneDelegate`, the
   prebuild template does not wire it yet) and prove it on an iOS 27 sim.
2. Change the default in `select-release-xcode.sh` from `26` to `27`, then
   update the assertions' expectations only via the script outputs (they follow
   it automatically) and the runbook note.

## Withdrawing a build from App Store review

Pull 2.7.7 (1028) before it can be approved via the App Store Connect API
(`appStoreVersionSubmissions` / reviewSubmissions cancel) in a one-off workflow
step, or ask Russell. Request an expedited review for the replacement when the
live build crashes on launch for every iOS 27 user.

## Shipping a fix

1. Merge, tag `ios-v<version>`, and run `ios.yml`. The `native-smoke-gate` job
   requires a green signed-in native smoke on the release SHA (it dispatches one
   if nobody ran it).
2. Read the build summary: `DTSDKName` must be `iphoneos26.x`.
3. Post the TestFlight build number, the IPA `DTSDKName`, and the green
   native-smoke run on the same SHA on the card.

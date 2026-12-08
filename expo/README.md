# Sentinel for Expo

Sends the JavaScript errors and unhandled promise rejections of an Expo app to [Sentinel](https://github.com/didisouzacosta/sentinel-lab), keeps them across a crash, and uploads the release build's source maps without `sentry-cli`. It is a thin layer over [`@didisouzacosta/sentinel/react-native`](https://github.com/didisouzacosta/sentinel-js#react-native-and-expo), with no `@sentry/*` dependency.

> **Status: 0.1.0.** Expo SDK 58+, Hermes. Native crashes are not covered (on iOS, use [SentinelKit](https://github.com/didisouzacosta/sentinel-ios) alongside).

## Install

```bash
npx expo install @didisouzacosta/sentinel-expo @didisouzacosta/sentinel expo-constants expo-file-system
```

## Set up

1. Add the config plugin with your project's DSN (Sentinel → Project settings → Client keys) and its slug:

   ```json
   {
     "expo": {
       "plugins": [
         ["@didisouzacosta/sentinel-expo", { "dsn": "https://<key>@sentinel.example.com/<id>", "project": "my-app" }]
       ]
     }
   }
   ```

   Run `npx expo prebuild` (or let EAS Build do it) after adding it.

2. Start the SDK once, at the top of the entry file (`app/_layout.tsx` with Expo Router):

   ```tsx
   import { Sentinel } from '@didisouzacosta/sentinel-expo';

   Sentinel.start();
   ```

3. Consent defaults to `required`: nothing leaves the device until the person agrees.

   ```ts
   Sentinel.grantConsent();   // after the person agrees
   Sentinel.revokeConsent();  // stops sending and deletes what is saved
   ```

   Consent is not remembered between launches: call `grantConsent()` after `start()` on each launch once the person has agreed (keep their answer in your own settings). Until then, events wait on disk and go out at that call. Pass `Sentinel.start({ consent: 'notRequired' })` if your app does not need it.

## What `start()` fills in

| Option | Default |
|---|---|
| `dsn` | `extra.sentinel.dsn`, written by the plugin |
| `release` | `<slug>@<version>+<buildNumber>` on iOS, `+<versionCode>` on Android (no `+…` without one) |
| `environment` | `development` under `__DEV__`, otherwise `production` |
| `storage` | a file in the app's cache folder (`sentinel/`), written synchronously so a fatal error is on disk before the app ends; the cache folder stays out of iCloud and Android backups. `storage: false` keeps the queue in memory only |

Every option of the React Native entry can be passed and wins over these (`beforeSend`, `fatalFlushMs`, `maxQueue`, a different `storage`…). Tags go through `Sentinel.setTag()` after `start()`. Events also carry an `app` context with the name, version and build.

## Source maps

Release builds run Hermes bytecode, so a stack frame reads `main.jsbundle:1:48213` until Sentinel has the build's source map. With the plugin, the iOS release build writes it to `ios/build/sentinel/main.jsbundle.map`; Android's release build writes `android/app/build/generated/sourcemaps/react/release/index.android.bundle.map` by itself. After each release build, upload them:

```bash
SENTINEL_AUTH_TOKEN=wst_… npx sentinel-expo upload-sourcemaps
```

- The token is an API token with the `write` scope (Sentinel → Settings → API tokens). It is read only from `SENTINEL_AUTH_TOKEN`, never from a flag, so it stays out of your shell history; in CI, store it as a secret.
- The release is computed from the app config the same way the app does, so the map matches the events as long as the config has not changed since the build (run the command right after it, from the same checkout).
- Before sending, the map drops the source text of `node_modules` files and the Hermes-only fields Sentinel does not use: a typical map goes from about 4 MB to 1 MB, under Sentinel's 5 MB limit. Your own files keep their source, so issues still show the code around each line. `--keep-sources` sends the map as built.
- Over plain HTTP the command only talks to `localhost`; any other Sentinel needs HTTPS, so the token never travels in clear text. It never follows a redirect with the token.
- The maps sit at fixed paths, so one left from an earlier build would go up under the new release: when the two maps were built more than an hour apart, the command warns; pass `--platform` to send only the one you just built. If `ios/.xcode.env` or `.xcode.env.local` sets `SOURCEMAP_FILE`, that path wins over the plugin's and the command will not find the new map.
- The Sentinel URL comes from the DSN, the project from the plugin's `project`. Override with `--url`, `--project`, `--release`, `--platform ios|android` or `--android-variant <variant>`; `--dry-run` shows what would be sent.
- Uploading after the error happened is fine: Sentinel maps the release's recent events again.

## Not covered

- Native crashes (Objective-C, Swift, Java, Kotlin).
- Source maps of development builds (the frames point to Metro) and of EAS Update bundles.
- JSC: only Hermes, Expo's default.

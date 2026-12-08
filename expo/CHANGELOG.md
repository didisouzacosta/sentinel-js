# Changelog

All notable changes to `@didisouzacosta/sentinel-expo`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [SemVer](https://semver.org/). Before 1.0, a minor version (0.x) may break the API.

## [Unreleased]

## [0.1.0] - 2026-12-08

### Added

- `Sentinel.start()` with Expo's defaults: the DSN from the config plugin (`extra.sentinel.dsn`), `release` `<slug>@<version>+<buildNumber|versionCode>`, `environment` `development` or `production`, the queue in a file under the app's cache folder (synchronous writes, out of backups; `storage: false` for memory only), and an `app` context with name, version and build. Anything passed to `start` wins.
- Config plugin (`plugins: [['@didisouzacosta/sentinel-expo', { dsn, project }]]`): writes `extra.sentinel`, and makes the iOS release build write the composed (Metro + Hermes) source map to `ios/build/sentinel/main.jsbundle.map`.
- `npx sentinel-expo upload-sourcemaps`: sends the iOS and Android source maps of the last release build to Sentinel under the release the app sends, with the token from `SENTINEL_AUTH_TOKEN`; `--platform`, `--release`, `--project`, `--url`, `--android-variant` and `--dry-run`. The map is slimmed before sending (no `node_modules` source text, no Hermes-only fields; `--keep-sources` to skip), refused over 5 MB, and the token only goes over HTTPS (or to `localhost`), never through a redirect. It warns when the iOS and Android maps were built more than an hour apart, and runs `expo config` with `npx --no-install` (Windows too).

[Unreleased]: https://github.com/didisouzacosta/sentinel-js/compare/expo-0.1.0...HEAD
[0.1.0]: https://github.com/didisouzacosta/sentinel-js/releases/tag/expo-0.1.0

# Playwright #40011 — `clock.install()` + Sentry Replay + Firefox = `NS_ERROR_NOT_INITIALIZED`

Minimal reproduction for [microsoft/playwright#40011](https://github.com/microsoft/playwright/issues/40011).

## Run tests

```bash
# Latest — 3 Firefox failures expected
npm run test:latest

# First bad version (1.57.0) — 3 Firefox failures expected
npm run test:1.57.0

# Last good version (1.56.1) — all pass
npm run test:1.56.1
```

Each script swaps the `@playwright/test` version, installs browsers, and runs tests.

## What happens

`clock.install()` patches `setTimeout` in every frame via `addInitScript`. This breaks Firefox when third-party code creates and destroys hidden iframes:

1. **Sentry's [`getNativeImplementation('setTimeout')`](https://github.com/getsentry/sentry-javascript/blob/3c63bec9c3ce2995ddc66d105777e395571d3df4/packages/browser-utils/src/getNativeImplementation.ts#L24-L56)** detects the non-native wrapper ([`isNativeFunction()`](https://github.com/getsentry/sentry-javascript/blob/fb67650bf316cfe723f4ab7003e06a28fb1b07f9/packages/core/src/utils/supports.ts#L118) returns `false`), creates a hidden iframe to get "clean" `setTimeout`, caches it, destroys the iframe. The cached reference is Playwright's [arrow function wrapper](https://github.com/microsoft/playwright/blob/e8bf68833fa50298f1c346079f0a1c1edf36c97c/packages/injected/src/clock.ts#L732) closed over the destroyed iframe's `ClockController`. Calling it later throws `NS_ERROR_NOT_INITIALIZED` synchronously.

2. **The clock's own timer loop** ([`_updateRealTimeTimer`](https://github.com/microsoft/playwright/blob/e8bf68833fa50298f1c346079f0a1c1edf36c97c/packages/injected/src/clock.ts#L235)) starts in every frame via [`inject()`](https://github.com/microsoft/playwright/blob/e8bf68833fa50298f1c346079f0a1c1edf36c97c/packages/injected/src/clock.ts#L741) → `resume()`, including transient iframes. When those iframes are destroyed, the clock's `originals.bound.setTimeout` (bound to the destroyed window) throws.

## Regression

Introduced in [`e8bf6883`](https://github.com/microsoft/playwright/commit/e8bf68833fa50298f1c346079f0a1c1edf36c97c) (PR [#37705](https://github.com/microsoft/playwright/pull/37705)), first released in **1.57.0**.

## Test results

The repro test suite includes 7 tests that isolate each variable:

| # | Test | What it proves | Expected | Firefox 1.56.1 | Firefox 1.57.0+ | Chromium | WebKit |
|---|------|----------------|----------|----------------|-----------------|----------|--------|
| 1a | Dead iframe setTimeout — raw call | Firefox throws for dead iframe functions | Firefox throws | throws | throws | ok | ok |
| 1b | Dead iframe setTimeout — `.bind(window)` | `.bind()` rebinds native functions to main window | all ok | ok | ok | ok | ok |
| 2 | Dead iframe setTimeout — `.bind(window)` + clock | `.bind()` is no-op on Playwright's arrow fn wrapper | all ok | ok | **FAIL** | ok | ok |
| 3a | Sentry Replay — no clock | `isNativeFunction()` fast path avoids iframe | all ok | ok | ok | ok | ok |
| 3b | Sentry Replay — wrapped setTimeout, no clock | iframe path is safe when iframe's setTimeout is native | all ok | ok | ok | ok | ok |
| 4 | Sentry Replay + `clock.install()` | **The bug** — clock patches iframe's setTimeout too | all ok | ok | **FAIL** | ok | ok |

## Real-world impact

In apps using Sentry Replay + Playwright clock in Firefox:
- `NS_ERROR_NOT_INITIALIZED` throws synchronously during Sentry Replay's [debounced flush](https://github.com/getsentry/sentry-javascript/blob/cb5265c53cea2a00ffbface881dcde493f784452/packages/core/src/utils/debounce.ts#L47-L65) (which uses the cached dead `setTimeout`)
- The flush is triggered by rrweb's MutationObserver during React DOM commits
- React's try/catch around `commitRoot` catches it
- Error boundary unmounts the app → **blank page**

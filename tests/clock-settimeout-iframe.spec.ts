import { expect, test } from '@playwright/test';

/**
 * Reproduces the core mechanism behind Playwright issue #40011.
 *
 * clock.install() patches setTimeout in every frame via addInitScript.
 * Sentry's getNativeImplementation('setTimeout') detects the non-native wrapper,
 * creates a hidden iframe to get a "clean" setTimeout, caches it, and destroys
 * the iframe. The cached reference is a dead Playwright clock wrapper closed
 * over the destroyed iframe's ClockController.
 *
 * @see https://github.com/microsoft/playwright/issues/40011
 *
 * Playwright clock source:
 * - install() + arrow wrapper: https://github.com/microsoft/playwright/blob/e8bf68833fa50298f1c346079f0a1c1edf36c97c/packages/injected/src/clock.ts#L715-L750
 * - _updateRealTimeTimer():    https://github.com/microsoft/playwright/blob/e8bf68833fa50298f1c346079f0a1c1edf36c97c/packages/injected/src/clock.ts#L235
 *
 * Sentry code:
 * - getNativeImplementation(): https://github.com/getsentry/sentry-javascript/blob/3c63bec9c3ce2995ddc66d105777e395571d3df4/packages/browser-utils/src/getNativeImplementation.ts#L24-L56
 * - isNativeFunction():        https://github.com/getsentry/sentry-javascript/blob/fb67650bf316cfe723f4ab7003e06a28fb1b07f9/packages/core/src/utils/supports.ts#L118
 * - debounce (setTimeoutImpl):  https://github.com/getsentry/sentry-javascript/blob/cb5265c53cea2a00ffbface881dcde493f784452/packages/core/src/utils/debounce.ts#L47-L65
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Sentry CDN bundle URL with tracing + replay. */
const SENTRY_CDN =
  'https://browser.sentry-cdn.com/10.47.0/bundle.tracing.replay.min.js';

/** Inline HTML page that inits Sentry with Replay at 100% sample rate. */
function sentryReplayPage(options: { headScripts?: string } = {}): string {
  return `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="UTF-8">
        <title>Playwright #40011 repro</title>
        ${options.headScripts ?? ''}
        <script src="${SENTRY_CDN}" crossorigin="anonymous"></script>
      </head>
      <body>
        <p data-testid="phase">booting</p>
        <script>
          Sentry.init({
            dsn: 'https://examplePublicKey@o0.ingest.sentry.io/0',
            integrations: [
              Sentry.replayIntegration({
                maskAllText: false,
                blockAllMedia: false,
              }),
            ],
            replaysSessionSampleRate: 1.0,
            replaysOnErrorSampleRate: 1.0,
          });
          document.querySelector('[data-testid="phase"]').textContent = 'ready';
        </script>
      </body>
    </html>
  `;
}

/** Collect NS_ERROR_NOT_INITIALIZED console errors. */
function collectNsErrors(page: import('@playwright/test').Page): string[] {
  const errors: string[] = [];

  page.on('console', (msg) => {
    if (
      msg.type() === 'error' &&
      msg.text().includes('NS_ERROR_NOT_INITIALIZED')
    ) {
      errors.push(msg.text());
    }
  });

  return errors;
}

/** Create iframe, grab setTimeout, destroy iframe, call cached reference. */
function deadIframeSetTimeout(options: { bind?: boolean } = {}): string {
  return `(() => {
    const iframe = document.createElement('iframe');
    iframe.hidden = true;
    document.head.appendChild(iframe);

    const contentWindow = iframe.contentWindow;
    if (!contentWindow) return { ok: false, error: 'contentWindow is null' };

    const cachedSetTimeout = ${
      options.bind
        ? 'contentWindow.setTimeout.bind(window)'
        : 'contentWindow.setTimeout'
    };
    document.head.removeChild(iframe);

    try {
      cachedSetTimeout(() => {}, 100);
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  })()`;
}

// ---------------------------------------------------------------------------
// 1. Dead iframe basics — Firefox behavior without Playwright or Sentry
// ---------------------------------------------------------------------------

test.describe('1. Dead iframe setTimeout (no clock, no Sentry)', () => {
  test('raw call — Firefox throws, Chrome/WebKit ok', async ({
    page,
    browserName,
  }) => {
    await page.goto('about:blank');
    const result = await page.evaluate(deadIframeSetTimeout());

    if (browserName === 'firefox') {
      expect(result.ok).toBe(false);
      expect(result.error).toContain('NS_ERROR_NOT_INITIALIZED');
    } else {
      expect(result.ok, `Unexpected error: ${result.error}`).toBe(true);
    }
  });

  test('.bind(window) — all browsers ok', async ({ page }) => {
    await page.goto('about:blank');
    const result = await page.evaluate(deadIframeSetTimeout({ bind: true }));

    expect(result.ok, `Unexpected error: ${result.error}`).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Dead iframe + Playwright clock — .bind() can't save arrow functions
// ---------------------------------------------------------------------------

test.describe('2. Dead iframe setTimeout + clock.install()', () => {
  test('.bind(window) is no-op on Playwright arrow fn wrapper', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date() });
    await page.goto('about:blank');

    const result = await page.evaluate(deadIframeSetTimeout({ bind: true }));

    // .bind(window) can't help — Playwright's wrapper is an arrow function,
    // so .bind() is a no-op. The closure still references the dead iframe's
    // clock. clock.install() internally calls inject() → resume(), so
    // _realTime is true and addTimer() calls _updateRealTimeTimer() →
    // embedder.setTimeout() → originals.bound.setTimeout (dead) → throws.
    expect(result.ok, `Unexpected error: ${result.error}`).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Sentry Replay — baseline without clock
// ---------------------------------------------------------------------------

test.describe('3. Sentry Replay without clock', () => {
  test('no errors — isNativeFunction() fast path avoids iframe', async ({
    page,
  }) => {
    const errors = collectNsErrors(page);

    await page.setContent(sentryReplayPage());
    await expect(page.getByTestId('phase')).toHaveText('ready');

    expect(
      errors,
      `Unexpected errors:\n${errors.join('\n')}`,
    ).toEqual([]);
  });

  test('wrapped setTimeout forces iframe path — still no errors', async ({
    page,
  }) => {
    const errors = collectNsErrors(page);

    // Inline <script> wraps setTimeout only on main page.
    // Sentry's isNativeFunction() returns false → iframe path.
    // But iframe's setTimeout is native, .bind(WINDOW) works.
    await page.setContent(
      sentryReplayPage({
        headScripts: `
          <script>
            var _origSetTimeout = window.setTimeout;
            window.setTimeout = function () {
              return _origSetTimeout.apply(window, arguments);
            };
          </script>
        `,
      }),
    );

    await expect(page.getByTestId('phase')).toHaveText('ready');

    expect(
      errors,
      `Unexpected errors:\n${errors.join('\n')}`,
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Sentry Replay + clock.install() — the bug
// ---------------------------------------------------------------------------

test.describe('4. Sentry Replay + clock.install()', () => {
  test('no NS_ERROR_NOT_INITIALIZED errors', async ({ page }) => {
    const errors = collectNsErrors(page);

    await page.clock.install({ time: new Date('2026-04-07T18:00:00Z') });

    await page.setContent(sentryReplayPage());
    await expect(page.getByTestId('phase')).toHaveText('ready');

    expect(
      errors,
      `NS_ERROR_NOT_INITIALIZED errors:\n${errors.join('\n')}`,
    ).toEqual([]);
  });
});

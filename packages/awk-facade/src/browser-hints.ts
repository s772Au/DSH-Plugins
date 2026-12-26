/**
 * Turning a launch failure into something an operator can act on.
 *
 * When the resolved Playwright client has no browser build for this platform, the
 * launch fails with a message that names the missing path but not the knob that chose
 * the client:
 *
 *   browserType.launch: Executable doesn't exist at
 *   C:\Users\…\ms-playwright\chromium_headless_shell-1234\…\chrome-headless-shell.exe
 *
 * That reads like a broken installation even though it is usually a resolution
 * problem: `AWK_PLAYWRIGHT_PATH` pointing at a client installed without browsers, or
 * `script.chromePath` pointing at something that is not Chrome. The hint below says
 * which two things to change; it is kept in its own module so it can be tested
 * without widening the facade's public surface.
 *
 * @module @awk/facade/browser-hints
 */

/** Signals that the launch never found a browser binary to run. */
const MISSING_BROWSER = /Executable doesn't exist|Executable not found|executablePath|spawn ENOENT|is not found|browser binaries are not installed|browser automation is unavailable/i;

/**
 * Extra guidance for a "no browser binary" failure, or `''` for anything else.
 *
 * @param message - the underlying launch error message.
 * @returns a hint to append to the operator-facing error, or an empty string.
 */
export function browserLaunchHint(message: string): string {
  if (!MISSING_BROWSER.test(message)) return '';
  return (
    ' — hint: the Playwright client selected by AWK_PLAYWRIGHT_PATH has no browser; ' +
    'set script.chromePath (AWK Chrome settings, or AWK_CHROME_PATH/CHROME_PATH) ' +
    'to an installed Chrome, or run `npx playwright install chromium` inside that client'
  );
}

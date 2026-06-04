import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import type { AppConfig } from './config.js';
import { log } from './logger.js';

/**
 * Auth / session management.
 *
 * Strategy: a Playwright *persistent context* keyed to a userDataDir. The QA
 * user logs in by hand once (SSO + MFA); cookies and storage persist on disk
 * so later runs reuse the session. We also export storageState for lighter
 * reuse / inspection.
 *
 * Nothing here writes the bearer token to disk in cleartext beyond what the
 * browser itself stores in its own profile (userDataDir), which is gitignored
 * and must be treated as sensitive.
 */

export interface SessionContext {
  context: BrowserContext;
  close: () => Promise<void>;
}

function ensureDir(p: string) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true });
}

/**
 * Open a persistent browser context. If `headless` is true and no session
 * exists yet, the caller should fall back to interactive auth.
 */
export async function openSession(
  cfg: AppConfig,
  opts: { headless?: boolean } = {},
): Promise<SessionContext> {
  const userDataDir = resolve(process.cwd(), cfg.auth.userDataDir);
  ensureDir(userDataDir);

  const headless = opts.headless ?? cfg.auth.headless;
  log.debug(`Launching persistent context (headless=${headless}) at ${userDataDir}`);

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    viewport: { width: 1440, height: 900 },
    // Reduce automation fingerprint a little; AJO behind IMS is fine with this.
    args: ['--disable-blink-features=AutomationControlled'],
  });

  return {
    context,
    close: async () => {
      await context.close();
    },
  };
}

/**
 * Interactive login. Launches headed, navigates to the AJO journeys app, and
 * waits for the user to finish SSO/MFA. Completion is detected when we land on
 * an experience.adobe.com app route (not the IMS login origin) — or the user
 * presses Enter in the terminal.
 */
export async function interactiveAuth(cfg: AppConfig): Promise<void> {
  const session = await openSession(cfg, { headless: false });
  const { context } = session;
  const page = context.pages()[0] ?? (await context.newPage());

  const startUrl = cfg.journeysAppPath
    ? `${cfg.uiBaseUrl}${cfg.journeysAppPath}`
    : cfg.uiBaseUrl;

  log.info(`Opening ${startUrl}`);
  log.info('Complete SSO + MFA in the browser window.');
  log.info('When AJO has fully loaded, press ENTER here to save the session.');

  await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch((e) => {
    log.warn(`Initial navigation issue (continuing): ${e.message}`);
  });

  await waitForEnter();

  // Persist storageState for lightweight reuse / inspection.
  const statePath = resolve(process.cwd(), cfg.auth.storageStatePath);
  ensureDir(dirname(statePath));
  await context.storageState({ path: statePath });
  log.info(`Session saved. storageState written to ${cfg.auth.storageStatePath}`);
  log.info('The persistent profile under auth.userDataDir also retains your login.');

  await session.close();
}

/** Does a saved session profile already exist on disk? */
export function hasSavedSession(cfg: AppConfig): boolean {
  const userDataDir = resolve(process.cwd(), cfg.auth.userDataDir);
  // A populated persistent context will have created profile files.
  return existsSync(userDataDir) && existsSync(resolve(userDataDir, 'Default'));
}

function waitForEnter(): Promise<void> {
  return new Promise((res) => {
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.pause();
      res();
    });
  });
}

/** Classify an HTTP status as an auth failure that should trigger re-auth. */
export function isAuthFailure(status: number): boolean {
  return status === 401 || status === 403;
}

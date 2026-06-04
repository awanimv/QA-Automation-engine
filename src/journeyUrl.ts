/**
 * Parse a journey id out of an AJO canvas URL.
 *
 * Observed shape (from discovery):
 *   https://experience.adobe.com/#/@tenant/sname:sandbox/journey-optimizer/journeys/journey/<uuid>
 *
 * Also accepts a bare uuid (in case someone passes the id directly).
 */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface ParsedJourneyUrl {
  journeyId: string;
  /** Tenant from @tenant, if present in the URL. */
  tenant?: string;
  /** Sandbox from sname:sandbox, if present. */
  sandbox?: string;
}

export function parseJourneyUrl(input: string): ParsedJourneyUrl {
  const raw = input.trim();

  // Bare uuid passed directly.
  if (UUID_RE.test(raw) && !raw.includes('/')) {
    const id = raw.match(UUID_RE)![0];
    return { journeyId: id };
  }

  // Prefer the id that follows .../journey/<uuid>.
  const afterJourney = raw.match(/\/journey\/([0-9a-f-]{36})/i);
  const journeyId = afterJourney
    ? afterJourney[1]
    : raw.match(UUID_RE)?.[0];

  if (!journeyId) {
    throw new Error(
      `Could not find a journey id (uuid) in the URL: ${input}\n` +
        `Expected a canvas URL like .../journey-optimizer/journeys/journey/<uuid>`,
    );
  }

  const tenant = raw.match(/@([A-Za-z0-9_-]+)/)?.[1];
  const sandbox = raw.match(/sname:([A-Za-z0-9_-]+)/)?.[1];

  return { journeyId, tenant, sandbox };
}

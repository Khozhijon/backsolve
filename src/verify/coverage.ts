import type { PageText } from '../ingest/types';
import type { VerifiedClaim } from '../schema/claim';
import { valuesClose } from './quote';
import { isMetricSpan, spotNumbers, type NumberSpan } from './spotter';

/**
 * Coverage line: "N of M numbers on the slides were read". A spotted metric
 * span counts as read when a kept (non-rejected) claim on the same slide has
 * that value. Overlap alone is not enough: a long quote can contain two
 * numbers while the claim is about only one of them.
 */
export interface Coverage {
  read: number;
  total: number;
  unread: NumberSpan[];
}

export function computeCoverage(pages: PageText[], claims: VerifiedClaim[], unreadPages: number[] = []): Coverage {
  const kept = claims.filter((c) => c.verification.status !== 'rejected');
  let read = 0;
  let total = 0;
  const unread: NumberSpan[] = [];
  for (const page of pages) {
    const spans = spotNumbers(page.page, page.text).filter(isMetricSpan);
    const onPage = kept.filter((c) => c.verification.page === page.page);
    for (const s of spans) {
      total++;
      const covered =
        !unreadPages.includes(page.page) &&
        onPage.some((c) => c.value !== null && (valuesClose(c.value, s.value) || (s.kind === 'percent' && valuesClose(c.value * 100, s.value))));
      if (covered) read++;
      else unread.push(s);
    }
  }
  return { read, total, unread };
}

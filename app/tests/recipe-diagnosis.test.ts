// tests/recipe-diagnosis.test.ts — Taiga SCOPE Task #662: the four failure classes are told apart from evidence alone.
import { pass, fail } from './helpers.mjs';
import { diagnose } from '../src/recipe-diagnosis.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const e = (o: Record<string, unknown>) => ({ outcome: 'unverifiable', signal: 'no_title_on_page', httpStatus: 200, expiryEvidence: false, ...o }) as never;
check(diagnose(e({ outcome: 'verified', signal: 'title_match' })).diagnosis === 'ok', 'verified is ok');
check(diagnose(e({ outcome: 'listing_or_expired', signal: 'expired_text_explicit', expiryEvidence: true })).diagnosis === 'expired', 'explicit expiry is expired');
check(diagnose(e({ outcome: 'mismatch', signal: 'other_job_id' })).diagnosis === 'identity_divergence', 'another job id is identity divergence, not a selector problem');
check(diagnose(e({ outcome: 'rate_limited', signal: 'http_429', httpStatus: 429 })).diagnosis === 'challenge_or_rate_limit', '429 is challenge/rate limit');
check(diagnose(e({ signal: 'login_wall', outcome: 'blocked' })).diagnosis === 'challenge_or_rate_limit', 'a login wall is never expiry or selector');
check(diagnose(e({ recipeReading: { signals: [], missing: ['title'] } })).diagnosis === 'selector_missing', 'a field the recipe could not find is selector missing');
check(diagnose(e({})).diagnosis === 'unknown', 'no evidence either way stays unknown');

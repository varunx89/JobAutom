import type { CanonicalJobPosting } from '../../config/schemas.ts';

export type ApplicationRoute = 'GOOGLE_FORMS' | 'DIRECT_EMAIL' | 'WEB_ATS' | 'MANUAL_REVIEW';

export interface RouteDecision {
  route: ApplicationRoute;
  canAutomate: boolean;
  requiresManualReview: boolean;
  reason: string;
}

/**
 * Capability-gated application channel router.
 * Prevents pretending unsupported complex channels are automated.
 */
export function routeApplicationChannel(posting: CanonicalJobPosting): RouteDecision {
  const url = posting.application_target.web_url || '';
  const email = posting.application_target.email_target?.to_address;

  if (posting.channel_type === 'GOOGLE_FORM' || url.includes('docs.google.com/forms') || url.includes('forms.gle')) {
    return {
      route: 'GOOGLE_FORMS',
      canAutomate: true,
      requiresManualReview: false,
      reason: 'Fully supported Google Forms automated pipeline via CDP and google-forms skill',
    };
  }

  if (posting.channel_type === 'DIRECT_EMAIL' || email) {
    return {
      route: 'DIRECT_EMAIL',
      canAutomate: true,
      requiresManualReview: false,
      reason: 'Direct recruiter email pipeline: generates draft with subject & CC for approval',
    };
  }

  if (
    posting.channel_type === 'ATS_GREENHOUSE' ||
    posting.channel_type === 'ATS_ASHBY' ||
    url.includes('greenhouse.io') ||
    url.includes('ashbyhq.com')
  ) {
    return {
      route: 'WEB_ATS',
      canAutomate: true,
      requiresManualReview: false,
      reason: 'Assisted web ATS automation via CDP browser daemon',
    };
  }

  // Complex multi-factor portals, Workday, coding challenges (HackerEarth, C-DOT), WhatsApp
  return {
    route: 'MANUAL_REVIEW',
    canAutomate: false,
    requiresManualReview: true,
    reason: 'Channel requires manual operator completion (unsupported ATS/CAPTCHA/Coding Portal). Tailored resume prepared.',
  };
}

import type { CanonicalJobPosting } from '../../config/schemas.ts';

export type ApplicationRoute = 'GOOGLE_FORMS' | 'DIRECT_EMAIL' | 'WEB_ATS' | 'MANUAL_REVIEW';

export interface RouteDecision {
  route: ApplicationRoute;
  canAutomate: boolean;
  requiresManualReview: boolean;
  reason: string;
}

export interface ChannelRouterOptions {
  emailAdapterConfigured?: boolean;
}

function hostMatches(hostname: string, domain: string): boolean {
  const h = hostname.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function parseUrlSafe(rawUrl: string | undefined): URL | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim());
  } catch {
    return null;
  }
}

/**
 * Capability-gated application channel router (CONF-10).
 * Evaluates ATS domain/channel classification BEFORE DIRECT_EMAIL capability gating.
 * Never pretends unsupported portals or unconfigured email senders are automated.
 */
export function routeApplicationChannel(
  posting: CanonicalJobPosting,
  options?: ChannelRouterOptions
): RouteDecision {
  const parsedUrl = parseUrlSafe(posting.application_target.web_url);
  const hostname = parsedUrl?.hostname ?? '';
  const pathname = parsedUrl?.pathname ?? '';
  const email = posting.application_target.email_target?.to_address;

  // 1. Google Forms (channel or verified Google Forms hostname)
  if (
    posting.channel_type === 'GOOGLE_FORM' ||
    hostMatches(hostname, 'forms.gle') ||
    (hostMatches(hostname, 'docs.google.com') && pathname.toLowerCase().includes('/forms'))
  ) {
    return {
      route: 'GOOGLE_FORMS',
      canAutomate: true,
      requiresManualReview: false,
      reason: 'Fully supported Google Forms automated pipeline via CDP and google-forms skill',
    };
  }

  // 2. Supported Web ATS platforms (Greenhouse, Ashby) — evaluated BEFORE DIRECT_EMAIL
  if (
    posting.channel_type === 'ATS_GREENHOUSE' ||
    posting.channel_type === 'ATS_ASHBY' ||
    hostMatches(hostname, 'greenhouse.io') ||
    hostMatches(hostname, 'ashbyhq.com')
  ) {
    return {
      route: 'WEB_ATS',
      canAutomate: true,
      requiresManualReview: false,
      reason: 'Assisted web ATS automation via CDP browser daemon',
    };
  }

  // 3. Workday / Microsoft Forms / Complex Portals -> MANUAL_REVIEW
  if (
    posting.channel_type === 'ATS_WORKDAY' ||
    hostMatches(hostname, 'myworkdayjobs.com') ||
    posting.channel_type === 'MICROSOFT_FORM' ||
    posting.channel_type === 'PORTAL_OTHER'
  ) {
    return {
      route: 'MANUAL_REVIEW',
      canAutomate: false,
      requiresManualReview: true,
      reason:
        'Channel requires manual operator completion (unsupported ATS/CAPTCHA/Coding Portal). Tailored resume prepared.',
    };
  }

  // 4. Direct Email — capability-gated to MANUAL_REVIEW unless an email adapter is configured
  if (posting.channel_type === 'DIRECT_EMAIL' || email) {
    if (options?.emailAdapterConfigured === true) {
      return {
        route: 'DIRECT_EMAIL',
        canAutomate: true,
        requiresManualReview: false,
        reason: 'Direct recruiter email pipeline: generates draft with subject & CC for approval',
      };
    }
    return {
      route: 'MANUAL_REVIEW',
      canAutomate: false,
      requiresManualReview: true,
      reason:
        'Direct email channel requires manual operator completion (no email sending adapter configured). Tailored resume prepared.',
    };
  }

  // 5. Fallback -> MANUAL_REVIEW
  return {
    route: 'MANUAL_REVIEW',
    canAutomate: false,
    requiresManualReview: true,
    reason:
      'Channel requires manual operator completion (unsupported ATS/CAPTCHA/Coding Portal). Tailored resume prepared.',
  };
}

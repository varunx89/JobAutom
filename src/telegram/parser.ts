import crypto from 'node:crypto';
import type { CanonicalJobPosting } from '../config/schemas.ts';

export interface ApplyitCommand {
  rawCommand: string;
  subIndex?: number;
  roleFilter?: string;
  templateOverride?: string;
  modelTier?: string;
  force: boolean;
  customNotes?: string;
}

export interface ExtractedJobSection {
  index: number;
  company: string;
  role: string;
  batch?: string[];
  compensation?: string;
  location?: string;
  skills?: string[];
  rawText: string;
  applyUrl?: string;
  applyEmail?: string;
}

export interface DisambiguationResult {
  isMultiJob: boolean;
  totalJobsFound: number;
  selectedJob?: ExtractedJobSection;
  candidateJobs: ExtractedJobSection[];
  needsUserChoice: boolean;
}

/**
 * Parses the /applyit command string.
 * Grammar:
 *   /applyit [<index>] [--role "Role Name"] [--template <name>] [--model <tier>] [--force] [-- <custom instructions>]
 */
export function parseApplyitCommand(text: string): ApplyitCommand {
  const trimmed = text.trim();
  const result: ApplyitCommand = {
    rawCommand: trimmed,
    force: false,
  };

  // Check for custom instructions delimiter '-- '
  const splitDashDash = trimmed.split(/\s+--\s+/);
  const commandPart = splitDashDash[0];
  if (splitDashDash.length > 1) {
    result.customNotes = splitDashDash.slice(1).join(' -- ').trim();
  }

  // Tokens in command part
  const tokens = commandPart.split(/\s+/);
  // tokens[0] is '/applyit' or similar

  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];

    if (/^#?\d+$/.test(t)) {
      result.subIndex = parseInt(t.replace('#', ''), 10);
      continue;
    }

    if (t === '--force') {
      result.force = true;
      continue;
    }

    if (t === '--template' && i + 1 < tokens.length) {
      result.templateOverride = tokens[++i];
      continue;
    }

    if (t === '--model' && i + 1 < tokens.length) {
      result.modelTier = tokens[++i];
      continue;
    }

    if (t === '--role') {
      // Could be quoted in commandPart
      const roleMatch = commandPart.match(/--role\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
      if (roleMatch) {
        result.roleFilter = roleMatch[1] || roleMatch[2] || roleMatch[3];
      }
      break; // handled via regex
    }
  }

  return result;
}

/**
 * Extracts links and emails from text.
 */
function extractDestination(text: string): { url?: string; email?: string } {
  // Check for Google Forms
  const gformsMatch = text.match(/https?:\/\/(?:docs\.google\.com\/forms\/[^\s]+|forms\.gle\/[^\s]+)/i);
  if (gformsMatch) {
    return { url: gformsMatch[0] };
  }

  // Check for general web application link
  const urlMatch = text.match(/https?:\/\/[^\s<>'")]+/i);
  
  // Check for email
  const emailMatch = text.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);

  // If there's an email in How to Apply section, prefer that or both
  if (emailMatch) {
    return {
      email: emailMatch[1],
      url: urlMatch ? urlMatch[0] : undefined,
    };
  }

  if (urlMatch) {
    return { url: urlMatch[0] };
  }

  return {};
}

/**
 * Parses a single text block into a structured job section.
 */
export function parseSingleJobSection(rawText: string, index: number = 1): ExtractedJobSection {
  const companyMatch = rawText.match(/(?:Company|Organization|Startup)\s*[:-]\s*([^\n\r]+)/i);
  const roleMatch = rawText.match(/(?:Role|Position|Job Title)\s*[:-]\s*([^\n\r]+)/i);
  const batchMatch = rawText.match(/(?:Batch|Graduation Year|Year of Passing)\s*[:-]\s*([^\n\r]+)/i);
  const salaryMatch = rawText.match(/(?:Stipend|Salary|Compensation|CTC)\s*[:-]\s*([^\n\r]+)/i);
  const locationMatch = rawText.match(/Location\s*[:-]\s*([^\n\r]+)/i);

  const dest = extractDestination(rawText);

  let batch: string[] | undefined;
  if (batchMatch) {
    const years = batchMatch[1].match(/\b(202\d)\b/g);
    if (years) batch = [...new Set(years)];
  }

  return {
    index,
    company: companyMatch ? companyMatch[1].trim() : 'Unknown Company',
    role: roleMatch ? roleMatch[1].trim() : 'Job Opening',
    batch,
    compensation: salaryMatch ? salaryMatch[1].trim() : undefined,
    location: locationMatch ? locationMatch[1].trim() : undefined,
    rawText: rawText.trim(),
    applyUrl: dest.url,
    applyEmail: dest.email,
  };
}

/**
 * Splits multi-job messages (e.g. "4) Company - Beroe... 5) Company - AtmousMind...")
 */
export function segmentMultiJobMessage(rawText: string): ExtractedJobSection[] {
  // Regex for numbered multi-job headers: e.g. "1) Company - " or "4) Company :"
  const numberedRegex = /(?:^|\n)\s*(\d+)\)\s*(?:Company\s*[:-]\s*[^\n]+)/gmi;
  const matches = [...rawText.matchAll(numberedRegex)];

  if (matches.length > 1) {
    const jobs: ExtractedJobSection[] = [];
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      const startIndex = match.index!;
      const endIndex = i + 1 < matches.length ? matches[i + 1].index! : rawText.length;
      const sliceText = rawText.slice(startIndex, endIndex);
      const jobNum = parseInt(match[1], 10);
      jobs.push(parseSingleJobSection(sliceText, jobNum));
    }
    return jobs;
  }

  // Also check for multiple "🚨 Referral Alert 🚨"
  const referralRegex = /🚨\s*Referral\s*Alert\s*🚨/gmi;
  const refMatches = [...rawText.matchAll(referralRegex)];
  if (refMatches.length > 1) {
    const jobs: ExtractedJobSection[] = [];
    for (let i = 0; i < refMatches.length; i++) {
      const startIndex = refMatches[i].index!;
      const endIndex = i + 1 < refMatches.length ? refMatches[i + 1].index! : rawText.length;
      const sliceText = rawText.slice(startIndex, endIndex);
      jobs.push(parseSingleJobSection(sliceText, i + 1));
    }
    return jobs;
  }

  // Single job post
  return [parseSingleJobSection(rawText, 1)];
}

/**
 * Resolves job selection against user /applyit command.
 */
export function disambiguateJobPost(rawText: string, command: ApplyitCommand): DisambiguationResult {
  const sections = segmentMultiJobMessage(rawText);

  if (sections.length <= 1) {
    return {
      isMultiJob: false,
      totalJobsFound: 1,
      selectedJob: sections[0],
      candidateJobs: sections,
      needsUserChoice: false,
    };
  }

  // Multi-job post detected!
  // Case A: User explicitly provided subIndex (/applyit 2)
  if (command.subIndex) {
    const match = sections.find((s) => s.index === command.subIndex);
    if (match) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: match,
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }
  }

  // Case B: User specified role filter (/applyit --role "Data Analytics")
  if (command.roleFilter) {
    const filterLower = command.roleFilter.toLowerCase();
    const match = sections.find((s) => s.role.toLowerCase().includes(filterLower));
    if (match) {
      return {
        isMultiJob: true,
        totalJobsFound: sections.length,
        selectedJob: match,
        candidateJobs: sections,
        needsUserChoice: false,
      };
    }
  }

  // Case C: Multi-job with no index or unresolvable filter -> Needs disambiguation
  return {
    isMultiJob: true,
    totalJobsFound: sections.length,
    selectedJob: undefined,
    candidateJobs: sections,
    needsUserChoice: true,
  };
}

/**
 * Assembles a CanonicalJobPosting object from parsed section and provenance.
 */
export function assembleCanonicalJobPosting(
  section: ExtractedJobSection,
  chatId: number,
  messageId: number,
  isMultiPost: boolean = false
): CanonicalJobPosting {
  const jobUuid = crypto.randomUUID();

  let channelType: CanonicalJobPosting['channel_type'] = 'PORTAL_OTHER';
  if (section.applyUrl?.includes('docs.google.com/forms') || section.applyUrl?.includes('forms.gle')) {
    channelType = 'GOOGLE_FORM';
  } else if (section.applyUrl?.includes('greenhouse.io')) {
    channelType = 'ATS_GREENHOUSE';
  } else if (section.applyUrl?.includes('ashbyhq.com')) {
    channelType = 'ATS_ASHBY';
  } else if (section.applyUrl?.includes('myworkdayjobs.com')) {
    channelType = 'ATS_WORKDAY';
  } else if (section.applyEmail) {
    channelType = 'DIRECT_EMAIL';
  }

  return {
    job_uuid: jobUuid,
    company_name: section.company,
    role_title: section.role,
    channel_type: channelType,
    application_target: {
      web_url: section.applyUrl,
      email_target: section.applyEmail
        ? {
            to_address: section.applyEmail,
            required_subject: `Application for ${section.role} - Referral`,
          }
        : undefined,
    },
    batch_eligibility: section.batch,
    location: section.location
      ? {
          city: section.location,
          workplace_type: section.location.toLowerCase().includes('remote') ? 'REMOTE' : 'ON_SITE',
        }
      : undefined,
    provenance: {
      telegram_chat_id: chatId,
      telegram_message_id: messageId,
      captured_at: new Date().toISOString(),
      is_multi_post: isMultiPost,
      post_sub_index: section.index,
    },
  };
}

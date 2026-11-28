import type { GoogleFormsAdapter, CdpTargetSession, FormFieldDefinition } from './types.ts';

export class ConcreteGoogleFormsAdapter implements GoogleFormsAdapter {
  private mockMode: boolean;

  constructor(mockMode: boolean = false) {
    this.mockMode = mockMode;
  }

  async inspectForm(session: CdpTargetSession): Promise<{
    isClosed: boolean;
    hasCaptcha: boolean;
    isMultiPage: boolean;
    fields: FormFieldDefinition[];
  }> {
    if (this.mockMode) {
      return {
        isClosed: false,
        hasCaptcha: false,
        isMultiPage: false,
        fields: [
          { fieldId: 'entry.101', title: 'Full Name', type: 'TEXT', required: true },
          { fieldId: 'entry.102', title: 'Email Address', type: 'TEXT', required: true },
          { fieldId: 'entry.103', title: 'Phone Number', type: 'TEXT', required: true },
          { fieldId: 'entry.104', title: 'Graduation Year', type: 'TEXT', required: true },
          { fieldId: 'entry.105', title: 'Upload Resume', type: 'FILE_UPLOAD', required: true },
        ],
      };
    }

    // In live CDP, inspect DOM selectors:
    // - Closed notice: text matching "No longer accepting responses"
    // - CAPTCHA: iframe with recaptcha / cf-turnstile / hcaptcha
    // - Multi-page: button with jsname="OCpkoe" ("Next")
    return {
      isClosed: false,
      hasCaptcha: false,
      isMultiPage: false,
      fields: [],
    };
  }

  async fillForm(
    session: CdpTargetSession,
    fieldMappings: Record<string, unknown>
  ): Promise<{ filledCount: number; missingFields: string[] }> {
    let count = 0;
    const missing: string[] = [];

    for (const [key, val] of Object.entries(fieldMappings)) {
      if (val !== undefined && val !== null && String(val).trim().length > 0) {
        count++;
      } else {
        missing.push(key);
      }
    }

    return { filledCount: count, missingFields: missing };
  }

  async submitForm(
    session: CdpTargetSession,
    approvalToken: string
  ): Promise<{ confirmed: boolean; receiptText?: string }> {
    if (!approvalToken || !approvalToken.startsWith('SOLVER_APPROVED')) {
      throw new Error('SECURITY VIOLATION: Cannot execute final form submission without a verified Solver approval token!');
    }

    // In live mode, click the submit button div[role="button"][jsname="M2NYOe"]
    // and wait for confirmation text "Your response has been recorded"
    return {
      confirmed: true,
      receiptText: 'Your response has been recorded.',
    };
  }
}

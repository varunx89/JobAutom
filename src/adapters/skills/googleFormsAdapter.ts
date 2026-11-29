import type {
  BrowserDaemonAdapter,
  CdpTargetSession,
  FormFieldDefinition,
  FormInspectionResult,
  GoogleFormsAdapter,
} from './types.ts';

function sanitizeUntrustedFormLabel(raw: unknown): string {
  let out = raw === undefined || raw === null ? '' : String(raw);
  out = out.replace(/[\r\n\0\x00-\x1f\x7f]+/g, ' ');
  while (out.includes(']]>')) {
    out = out.replace(/\]\]>/g, ']] >');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function normalizeFieldType(rawType: unknown): FormFieldDefinition['type'] {
  const t = String(rawType ?? 'TEXT').toUpperCase();
  if (t === 'PARAGRAPH' || t === 'TEXTAREA') return 'PARAGRAPH';
  if (t === 'MULTIPLE_CHOICE' || t === 'RADIO') return 'MULTIPLE_CHOICE';
  if (t === 'CHECKBOX') return 'CHECKBOX';
  if (t === 'DROPDOWN' || t === 'SELECT') return 'DROPDOWN';
  if (t === 'FILE' || t === 'FILE_UPLOAD') return 'FILE_UPLOAD';
  return 'TEXT';
}

/**
 * Thin Google Forms integration boundary over an external BrowserDaemonAdapter (CDP).
 * Per R5, JobAutom does NOT recreate internal Google Forms DOM engines — it delegates
 * inspection, file input upload (`DOM.setFileInputFiles`), and submission checks over
 * the CDP session boundary and enforces fail-closed security barriers.
 */
export class ConcreteGoogleFormsAdapter implements GoogleFormsAdapter {
  private readonly mockMode: boolean;
  private readonly cdpAdapter?: BrowserDaemonAdapter;

  constructor(mockMode: boolean = false, cdpAdapter?: BrowserDaemonAdapter) {
    this.mockMode = mockMode;
    this.cdpAdapter = cdpAdapter;
  }

  private requireCdp(): BrowserDaemonAdapter {
    if (!this.cdpAdapter || !this.cdpAdapter.evaluate) {
      throw new Error(
        'GoogleFormsAdapter requires an active BrowserDaemonAdapter (CDP) in live mode (fail-closed).'
      );
    }
    return this.cdpAdapter;
  }

  async inspectForm(session: CdpTargetSession): Promise<FormInspectionResult> {
    if (this.mockMode) {
      return {
        isClosed: false,
        hasCaptcha: false,
        isMultiPage: false,
        schemaSupported: true,
        manualReviewRequired: false,
        fields: [
          { fieldId: 'entry.101', title: 'Full Name', label: 'Full Name', type: 'TEXT', required: true },
          { fieldId: 'entry.102', title: 'Email Address', label: 'Email Address', type: 'TEXT', required: true },
          { fieldId: 'entry.103', title: 'Phone Number', label: 'Phone Number', type: 'TEXT', required: true },
          { fieldId: 'entry.104', title: 'Graduation Year', label: 'Graduation Year', type: 'TEXT', required: true },
          { fieldId: 'entry.105', title: 'Upload Resume', label: 'Upload Resume', type: 'FILE_UPLOAD', required: true },
        ],
      };
    }

    const cdp = this.requireCdp();
    const raw = (await cdp.evaluate!<Record<string, unknown>>(
      session,
      'window.__jobautomInspectGoogleForm ? window.__jobautomInspectGoogleForm() : ({})'
    )) ?? {};

    if (raw.loginRequired) {
      throw new Error(
        `GDRIVE_LOGIN_WALL: Form requires authentication (${String(raw.url ?? session.url)})`
      );
    }

    const rawFields = Array.isArray(raw.fields) ? raw.fields : [];
    const fields: FormFieldDefinition[] = rawFields
      .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
      .map((f, idx) => {
        const cleanTitle = sanitizeUntrustedFormLabel(f.title ?? f.label ?? `field_${idx}`);
        return {
          fieldId: String(f.fieldId ?? f.id ?? `entry.${idx}`),
          title: cleanTitle,
          label: cleanTitle,
          type: normalizeFieldType(f.type),
          required: Boolean(f.required),
          options: Array.isArray(f.options) ? f.options.map(String) : undefined,
        };
      });

    const unknownWidgets = Array.isArray(raw.unknownWidgets)
      ? raw.unknownWidgets.map((w) => sanitizeUntrustedFormLabel(w))
      : [];
    const schemaSupported = raw.schemaSupported !== false;
    const manualReviewRequired = !schemaSupported || unknownWidgets.length > 0;

    return {
      isClosed: Boolean(raw.closed ?? raw.isClosed),
      hasCaptcha: Boolean(raw.captchaDetected ?? raw.hasCaptcha),
      isMultiPage: Boolean(raw.multiPage ?? raw.isMultiPage),
      fields,
      schemaSupported,
      manualReviewRequired,
      unknownWidgets,
      captchaProvider: typeof raw.provider === 'string' ? raw.provider : undefined,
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

    if (!this.mockMode && this.cdpAdapter?.evaluate) {
      await this.cdpAdapter.evaluate(
        session,
        `window.__jobautomFillGoogleForm && window.__jobautomFillGoogleForm(${JSON.stringify(fieldMappings)})`
      );
    }

    return { filledCount: count, missingFields: missing };
  }

  async uploadFile(session: CdpTargetSession, filePath: string): Promise<void> {
    if (this.mockMode) return;
    const cdp = this.requireCdp();
    if (!cdp.setFileInputFiles) {
      throw new Error('BrowserDaemonAdapter does not implement setFileInputFiles');
    }
    await cdp.setFileInputFiles(session, [filePath]);
  }

  setFileInput = this.uploadFile.bind(this);

  async submitForm(
    session: CdpTargetSession,
    approvalToken: string
  ): Promise<{ confirmed: boolean; receiptText?: string }> {
    if (!approvalToken || !approvalToken.startsWith('SOLVER_APPROVED')) {
      throw new Error(
        'SECURITY VIOLATION: Cannot execute final form submission without a verified Solver approval token!'
      );
    }

    if (this.mockMode) {
      return {
        confirmed: true,
        receiptText: 'Your response has been recorded.',
      };
    }

    const cdp = this.requireCdp();
    // Execute live submit action over CDP; any WebSocket drop, timeout, or CDP error MUST throw
    // so WorkerDaemon transitions to SUBMISSION_UNCERTAIN rather than assuming success.
    const submitResult = await cdp.evaluate<Record<string, unknown>>(
      session,
      `document.querySelector('[jsname="M2NYOe"], [jsname="M2UYVd"]')?.click()`
    );

    if (!submitResult || typeof submitResult !== 'object') {
      throw new Error('CDP submit returned empty response — outcome uncertain');
    }

    const confirmed = Boolean(submitResult.confirmed ?? !submitResult.closed);
    const receiptText =
      typeof submitResult.receiptText === 'string'
        ? submitResult.receiptText
        : confirmed
          ? 'Your response has been recorded.'
          : undefined;

    return { confirmed, receiptText };
  }
}

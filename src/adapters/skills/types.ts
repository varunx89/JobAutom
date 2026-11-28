export interface CompileDiagnostics {
  success: boolean;
  pageCount?: number;
  errors?: string[];
  warnings?: string[];
  outputPdfPath?: string;
}

export interface AgenticLeafAdapter {
  tailorResume(sourcePath: string, jdText: string, constraints: Record<string, unknown>): Promise<{ diff: string; patchedTex: string }>;
  compileProject(entryFile: string, compilerBin?: string): Promise<CompileDiagnostics>;
  validatePdf(pdfPath: string, maxPages?: number): Promise<{ valid: boolean; pageCount: number; errors: string[] }>;
}

export interface CdpTargetSession {
  targetId: string;
  sessionId: string;
  url: string;
}

export interface BrowserDaemonAdapter {
  createIsolatedTab(url?: string): Promise<CdpTargetSession>;
  navigate(session: CdpTargetSession, url: string): Promise<void>;
  captureFullPageScreenshot(session: CdpTargetSession, outputPath: string): Promise<Buffer>;
  closeTab(session: CdpTargetSession): Promise<void>;
  isConnected(): Promise<boolean>;
}

export interface FormFieldDefinition {
  fieldId: string;
  title: string;
  type: 'TEXT' | 'PARAGRAPH' | 'MULTIPLE_CHOICE' | 'CHECKBOX' | 'DROPDOWN' | 'FILE_UPLOAD';
  required: boolean;
  options?: string[];
}

export interface GoogleFormsAdapter {
  inspectForm(session: CdpTargetSession): Promise<{
    isClosed: boolean;
    hasCaptcha: boolean;
    isMultiPage: boolean;
    fields: FormFieldDefinition[];
  }>;
  fillForm(session: CdpTargetSession, fieldMappings: Record<string, unknown>): Promise<{ filledCount: number; missingFields: string[] }>;
  submitForm(session: CdpTargetSession, approvalToken: string): Promise<{ confirmed: boolean; receiptText?: string }>;
}

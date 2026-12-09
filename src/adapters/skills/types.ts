export interface CompileDiagnosticItem {
  severity?: string;
  line?: number;
  file?: string;
  message: string;
}

export interface CompileDiagnostics {
  success: boolean;
  pageCount?: number;
  errors?: string[];
  warnings?: string[];
  outputPdfPath?: string;
  diagnostics?: CompileDiagnosticItem[];
  pdfBase64?: string;
}

export interface RepairCompileOptions {
  entryFile: string;
  outputPdfPath: string;
  baselinePdfPath?: string;
  maxRepairCycles?: number;
}

export interface RepairCompileResult {
  success: boolean;
  fallbackUsed: boolean;
  repairsUsed: number;
  outputPdfPath?: string;
  errors?: string[];
  warning?: string;
}

export interface AgenticLeafAdapter {
  tailorResume(
    sourcePath: string,
    jdText: string,
    constraints: Record<string, unknown>
  ): Promise<{ diff: string; patchedTex: string; warnings?: string[] }>;
  compileProject(entryFile: string, compilerBin?: string): Promise<CompileDiagnostics>;
  validatePdf(
    pdfPath: string,
    maxPages?: number
  ): Promise<{ valid: boolean; pageCount: number; errors: string[] }>;
  patchProjectFile?(
    filePath: string,
    content: string
  ): Promise<{ patched: boolean; filePath: string }>;
  getCompileDiagnostics?(entryFile?: string): Promise<{ diagnostics: CompileDiagnosticItem[] }>;
  compileWithRepairOrFallback?(options: RepairCompileOptions): Promise<RepairCompileResult>;
}

export interface CdpTargetSession {
  targetId: string;
  sessionId: string;
  url: string;
  browserContextId?: string;
  wsUrl?: string;
}

export interface BrowserDaemonAdapter {
  createIsolatedTab(url?: string): Promise<CdpTargetSession>;
  navigate(session: CdpTargetSession, url: string): Promise<void>;
  captureFullPageScreenshot(session: CdpTargetSession, outputPath: string): Promise<Buffer>;
  closeTab(session: CdpTargetSession): Promise<void>;
  isConnected(): Promise<boolean>;
  evaluate?<T = unknown>(session: CdpTargetSession, expression: string): Promise<T>;
  setFileInputFiles?(session: CdpTargetSession, files: string[], nodeId?: number): Promise<void>;
}

export interface FormFieldDefinition {
  fieldId: string;
  title: string;
  label?: string;
  type: 'TEXT' | 'PARAGRAPH' | 'MULTIPLE_CHOICE' | 'CHECKBOX' | 'DROPDOWN' | 'FILE_UPLOAD';
  required: boolean;
  options?: string[];
}

export interface FormInspectionResult {
  isClosed: boolean;
  hasCaptcha: boolean;
  isMultiPage: boolean;
  fields: FormFieldDefinition[];
  schemaSupported?: boolean;
  manualReviewRequired?: boolean;
  unknownWidgets?: string[];
  captchaProvider?: string;
}

export interface GoogleFormsAdapter {
  inspectForm(session: CdpTargetSession): Promise<FormInspectionResult>;
  fillForm(
    session: CdpTargetSession,
    fieldMappings: Record<string, unknown>
  ): Promise<{ filledCount: number; missingFields: string[] }>;
  uploadFile?(session: CdpTargetSession, filePath: string): Promise<void>;
  submitForm(
    session: CdpTargetSession,
    approvalToken: string
  ): Promise<{ confirmed: boolean; receiptText?: string }>;
}

export interface EmailApplicationDraft {
  to: string;
  cc?: string[];
  bcc?: string[];
  from?: string;
  subject: string;
  bodyMarkdown: string;
  attachmentPaths?: string[];
  companyName?: string;
  roleTitle?: string;
}

export interface EmailDraftValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  wordCount: number;
  normalizedTo: string;
  normalizedCc: string[];
  normalizedSubject: string;
}

export interface GmailApplyAdapter {
  isConfigured(): boolean;
  validateDraft(draft: EmailApplicationDraft, workspaceDir?: string): EmailDraftValidationResult;
  renderPreviewHtml(draft: EmailApplicationDraft & { draftId?: string; senderEmail?: string }): string;
  renderReceiptHtml(receipt: EmailApplicationDraft & { draftId?: string; messageId?: string; threadId?: string; sentAtIso: string; senderEmail?: string }): string;
}

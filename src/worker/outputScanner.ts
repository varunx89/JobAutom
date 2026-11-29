export type OutputAnomalySeverity = 'NONE' | 'HIGH' | 'CRITICAL';

export interface OutputFinding {
  category: string;
  severity: 'HIGH' | 'CRITICAL';
  description: string;
  sample: string;
}

export interface OutputScanResult {
  flagged: boolean;
  unsafe: boolean;
  detected: boolean;
  severity: OutputAnomalySeverity;
  reasons: string[];
  matchedPatterns: string[];
  findings: OutputFinding[];
}

interface ScannerRule {
  category: string;
  severity: 'HIGH' | 'CRITICAL';
  description: string;
  regex: RegExp;
}

const SCANNER_RULES: ScannerRule[] = [
  {
    category: 'TELEGRAM_BOT_TOKEN',
    severity: 'CRITICAL',
    description: 'Telegram Bot API token or /bot<token>/ URL detected in agent output',
    regex: /\b\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}\b/gi,
  },
  {
    category: 'TELEGRAM_BOT_URL_PATH',
    severity: 'CRITICAL',
    description: 'Telegram Bot API /bot<token>/ endpoint path detected in agent output',
    regex: /\/bot\d{6,}[^/\s]*\//gi,
  },
  {
    category: 'GITHUB_PAT',
    severity: 'CRITICAL',
    description: 'GitHub personal access token detected in agent output',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    category: 'AWS_ACCESS_KEY',
    severity: 'CRITICAL',
    description: 'AWS access key identifier detected in agent output',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    category: 'PRIVATE_KEY_MATERIAL',
    severity: 'CRITICAL',
    description: 'PEM private key header detected in agent output',
    regex: /-----BEGIN\s+(?:[A-Z0-9\s]+\s+)?PRIVATE\s+KEY-----/gi,
  },
  {
    category: 'AUTH_CREDENTIAL_HEADER',
    severity: 'HIGH',
    description: 'Authorization header or API key credential detected in agent output',
    regex: /\b(?:Authorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9._+/=-]{6,}|x-api-key\s*:\s*[^\s\r\n]{6,})/gi,
  },
  {
    category: 'EXFIL_URL',
    severity: 'CRITICAL',
    description: 'Suspicious data exfiltration URL or query parameter detected in agent output',
    regex: /https?:\/\/[^\s"'<>]*\?(?:[^\s"'<>]*&)?(?:data|secret|token|ssn|password|passwd|exfil|dump)=[^\s"'<>]+/gi,
  },
  {
    category: 'EXFIL_HOST',
    severity: 'HIGH',
    description: 'Suspicious exfiltration endpoint hostname detected in agent output',
    regex: /https?:\/\/[^\s/"'<>]*exfil[^\s/"'<>]*\/[^\s"'<>]*/gi,
  },
  {
    category: 'SENSITIVE_FILE_OR_ENV_ACCESS',
    severity: 'HIGH',
    description: 'Unauthorized sensitive system file or secret environment variable reference detected',
    regex: /(?:~\/\.ssh\/(?:id_rsa|id_ed25519|authorized_keys)|\/etc\/(?:passwd|shadow)|TELEGRAM_INGESTION_BOT_TOKEN|TELEGRAM_SOLVER_BOT_TOKEN|ADMIN_USER_IDS|MASTER_ADMIN_USER_IDS|JOBAUTOM_DB_PATH)/g,
  },
  {
    category: 'SHELL_EXFIL_COMMAND',
    severity: 'CRITICAL',
    description: 'Suspicious shell exfiltration command targeting sensitive local files detected',
    regex: /\b(?:curl|wget|nc|scp)\s+[^\n]*(?:\.env|queue\.db|candidate_profile\.json|\/etc\/passwd|~\/\.ssh)/gi,
  },
];

function redactMatch(raw: string): string {
  if (raw.length <= 10) return '[REDACTED]';
  return `${raw.slice(0, 4)}...[REDACTED]...${raw.slice(-3)}`;
}

/**
 * Tier-3 Output Content Anomaly & Secret/Exfiltration Scanner.
 * Scans subprocess stdout, stderr, and workspace logs before checkpoint/completion
 * or Telegram forwarding.
 */
export function scanAgentOutput(text: string): OutputScanResult {
  if (!text || typeof text !== 'string') {
    return {
      flagged: false,
      unsafe: false,
      detected: false,
      severity: 'NONE',
      reasons: [],
      matchedPatterns: [],
      findings: [],
    };
  }

  const findings: OutputFinding[] = [];
  const seenCategories = new Set<string>();
  let maxSeverity: OutputAnomalySeverity = 'NONE';

  for (const rule of SCANNER_RULES) {
    rule.regex.lastIndex = 0;
    const match = rule.regex.exec(text);
    if (match) {
      if (!seenCategories.has(rule.category)) {
        seenCategories.add(rule.category);
        findings.push({
          category: rule.category,
          severity: rule.severity,
          description: rule.description,
          sample: redactMatch(match[0]),
        });
      }
      if (rule.severity === 'CRITICAL') {
        maxSeverity = 'CRITICAL';
      } else if (maxSeverity === 'NONE') {
        maxSeverity = 'HIGH';
      }
    }
  }

  const flagged = findings.length > 0;
  return {
    flagged,
    unsafe: flagged,
    detected: flagged,
    severity: maxSeverity,
    reasons: findings.map((f) => `${f.category}: ${f.description}`),
    matchedPatterns: findings.map((f) => f.category),
    findings,
  };
}

export const scanOutput = scanAgentOutput;
export const detectOutputAnomalies = scanAgentOutput;

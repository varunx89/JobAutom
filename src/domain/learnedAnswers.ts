import fs from 'node:fs';
import path from 'node:path';

export interface LearnedAnswerEntry {
  note: string;
  company?: string;
  added_at: string;
}

const LEARNED_ANSWERS_FILENAME = 'learned_answers.json';
const MAX_LEARNED_ENTRIES = 50;

export function getLearnedAnswersPath(configDir: string): string {
  return path.join(configDir, LEARNED_ANSWERS_FILENAME);
}

/**
 * Loads operator-saved reusable Q&A facts (e.g. Drive resume URL, LeetCode URL, study status)
 * from `config/learned_answers.json`. Returns an empty list if absent or invalid.
 */
export function loadLearnedAnswers(configDir: string): LearnedAnswerEntry[] {
  const filePath = getLearnedAnswersPath(configDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is LearnedAnswerEntry =>
          Boolean(item && typeof item === 'object' && typeof item.note === 'string' && item.note.trim().length > 0)
      )
      .map((item) => ({
        note: item.note.trim(),
        company: typeof item.company === 'string' && item.company.trim() ? item.company.trim() : undefined,
        added_at: typeof item.added_at === 'string' ? item.added_at : new Date().toISOString(),
      }));
  } catch {
    return [];
  }
}

function saveLearnedAnswers(configDir: string, entries: LearnedAnswerEntry[]): void {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const filePath = getLearnedAnswersPath(configDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Appends a reusable non-sensitive answer note for future job forms (deduplicated).
 */
export function addLearnedAnswer(
  configDir: string,
  note: string,
  company?: string
): { entries: LearnedAnswerEntry[]; added: boolean } {
  const cleanNote = note.trim();
  if (!cleanNote) {
    return { entries: loadLearnedAnswers(configDir), added: false };
  }

  const existing = loadLearnedAnswers(configDir);
  const norm = cleanNote.toLowerCase();
  if (existing.some((e) => e.note.toLowerCase() === norm)) {
    return { entries: existing, added: false };
  }

  const next = [
    ...existing,
    {
      note: cleanNote,
      ...(company?.trim() ? { company: company.trim() } : {}),
      added_at: new Date().toISOString(),
    },
  ].slice(-MAX_LEARNED_ENTRIES);

  saveLearnedAnswers(configDir, next);
  return { entries: next, added: true };
}

/**
 * Removes a saved answer by 1-based index. Returns the removed entry or null.
 */
export function removeLearnedAnswer(configDir: string, index1Based: number): LearnedAnswerEntry | null {
  const existing = loadLearnedAnswers(configDir);
  const idx = index1Based - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= existing.length) {
    return null;
  }
  const [removed] = existing.splice(idx, 1);
  saveLearnedAnswers(configDir, existing);
  return removed;
}

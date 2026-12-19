export interface ParsedBatchLine {
  rawLine: string;
  trainCode: string;
  origin: string;
  dest: string;
  date: string;
}

const DATE_RE = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/;
const TRAIN_CODE_RE = /^([GCDZTKYS]\d{1,5}|\d{4,5})$/i;

function normalizeDate(year: string, month: string, day: string): string {
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Parse multi-line batch train text into structured entries.
 * Supported examples:
 *   G1 北京南 上海虹桥
 *   G1317 合肥南->苏州南
 *   Z21 北京西,拉萨 2024-07-12
 *   G21
 */
export function parseBatchLines(text: string, fallbackDate: string): ParsedBatchLine[] {
  const results: ParsedBatchLine[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    let line = trimmed;
    let date = fallbackDate;

    // Extract optional YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD date token
    const dateMatch = line.match(DATE_RE);
    if (dateMatch) {
      date = normalizeDate(dateMatch[1], dateMatch[2], dateMatch[3]);
      line = line.replace(dateMatch[0], ' ').trim();
    }

    // Normalize common separators (arrows, dashes, Chinese commas, 到/至)
    const normalized = line
      .replace(/->|→|—|–|－|至|到/g, ' ')
      .replace(/[,，、;；\t]+/g, ' ')
      .replace(/-/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!normalized) continue;
    const tokens = normalized.split(' ').filter(Boolean);
    if (tokens.length === 0) continue;

    // Find train code token (usually first token)
    let codeIdx = tokens.findIndex((tok) => TRAIN_CODE_RE.test(tok));
    if (codeIdx < 0) codeIdx = 0;

    const trainCode = tokens[codeIdx].toUpperCase();
    const rest = tokens.filter((_, idx) => idx !== codeIdx);
    const origin = rest[0] || '';
    const dest = rest[1] || '';

    results.push({
      rawLine: trimmed,
      trainCode,
      origin,
      dest,
      date,
    });
  }

  return results;
}

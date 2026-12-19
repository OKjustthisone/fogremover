export interface ParsedFlightBatchLine {
  rawLine: string;
  flightCode: string;
  airports: string[];
  date: string;
}

const DATE_RE = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/;
// 2-char IATA carrier (with at least 1 digit in number) or 3-letter ICAO carrier + digits
const IATA_FLIGHT_RE = /^([A-Z]{2}|[A-Z]\d|\d[A-Z])\d{1,4}[A-Z]?$/i;
const ICAO_FLIGHT_RE = /^[A-Z]{3}\d{1,4}[A-Z]?$/i;

function normalizeDate(year: string, month: string, day: string): string {
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function isFlightToken(tok: string): boolean {
  // Pure 3-letter tokens without digits are IATA airport codes (e.g. PEK, JFK, NRT)
  if (/^[A-Z]{3}$/i.test(tok)) return false;
  return IATA_FLIGHT_RE.test(tok) || ICAO_FLIGHT_RE.test(tok);
}

/**
 * Parse multi-line batch flight input.
 * Supported examples:
 *   CA981 PEK JFK
 *   MU5101 SHA PEK 2026-08-01
 *   CA981
 *   PVG->NRT
 *   PEK→DXB→LHR
 *   北京大兴 成都天府
 */
export function parseFlightBatchLines(
  text: string,
  fallbackDate: string,
): ParsedFlightBatchLine[] {
  const results: ParsedFlightBatchLine[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    let line = trimmed;
    let date = fallbackDate;

    const dateMatch = line.match(DATE_RE);
    if (dateMatch) {
      date = normalizeDate(dateMatch[1], dateMatch[2], dateMatch[3]);
      line = line.replace(dateMatch[0], ' ').trim();
    }

    const normalized = line
      .replace(/->|→|—|–|－|至|到/g, ' ')
      .replace(/[,，、;；\t]+/g, ' ')
      .replace(/-/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!normalized) continue;
    const tokens = normalized.split(' ').filter(Boolean);
    if (tokens.length === 0) continue;

    let flightCode = '';
    const airports: string[] = [];

    const first = tokens[0];
    if (isFlightToken(first)) {
      flightCode = first.toUpperCase();
      for (let i = 1; i < tokens.length; i++) {
        airports.push(tokens[i]);
      }
    } else {
      for (const tok of tokens) {
        airports.push(tok);
      }
    }

    if (!flightCode && airports.length < 2) {
      // Single unrecognized token: try treating it as a flight code
      flightCode = first.toUpperCase();
      airports.length = 0;
    }

    results.push({
      rawLine: trimmed,
      flightCode,
      airports,
      date,
    });
  }

  return results;
}

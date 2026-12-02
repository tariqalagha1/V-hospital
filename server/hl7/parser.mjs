/**
 * HL7 v2 pipe-delimited parser (deliberately small).
 *
 * Supports what the interface needs: segments, fields, repetitions (~), components (^),
 * subcomponents (&), HL7 escape sequences, and both \r and \n segment terminators.
 * It does not model Z-segments, and it does not attempt encoding-character negotiation.
 */

export const SEGMENT_TERMINATOR = /\r\n|\r|\n/;

const ESCAPES = { F: '|', S: '^', R: '~', T: '&', E: '\\', '"': '\'', '.br': '\n' };

export function unescape(value) {
  if (value == null) return value;
  return String(value).replace(/\\([FSRTE."]|\.br)\\/g, (_, code) => ESCAPES[code] ?? '');
}

export function parseMessage(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'empty message', segments: [] };
  }
  const text = raw.replace(/^\u000b/, '').replace(/\u001c\r?$/, '').trim();
  const lines = text.split(SEGMENT_TERMINATOR).filter((l) => l.trim().length > 0);
  if (!lines.length) return { ok: false, error: 'no segments', segments: [] };
  if (!lines[0].startsWith('MSH')) return { ok: false, error: 'first segment must be MSH', segments: [] };

  const fieldSep = lines[0][3];
  if (!fieldSep || fieldSep === 'M') return { ok: false, error: 'missing field separator', segments: [] };

  const segments = lines.map((line) => {
    const fields = line.split(fieldSep);
    return { id: fields[0], fields, raw: line };
  });

  const msh = segments[0];
  // MSH-1 is the separator itself; MSH-2 is the encoding characters, so field n is at index n-1
  const enc = msh.fields[1] ?? '^~\\&';
  return {
    ok: true,
    segments,
    separator: fieldSep,
    encoding: { component: enc[0] ?? '^', repetition: enc[1] ?? '~', escape: enc[2] ?? '\\', subcomponent: enc[3] ?? '&' },
    get: (segmentId, occurrence = 0) => segments.filter((s) => s.id === segmentId)[occurrence] ?? null,
    all: (segmentId) => segments.filter((s) => s.id === segmentId),
  };
}

/**
 * Field accessors work on a segment object from parseMessage.
 *
 * Indexing differs by segment: MSH-1 *is* the field separator, so MSH-n lives at fields[n-1],
 * while every other segment starts with its literal id at fields[0], so SEG-n lives at fields[n].
 * Getting this wrong shifts every field by one and is the classic HL7 parsing bug.
 */
export function field(segment, n) {
  if (!segment) return null;
  const index = segment.id === 'MSH' ? n - 1 : n;
  const v = segment.fields[index];
  return v === undefined || v === '' ? null : v;
}

export function component(value, index = 1) {
  if (value == null) return null;
  const parts = String(value).split('^');
  const v = parts[index - 1];
  return v === undefined || v === '' ? null : unescape(v);
}

export function repetition(value, index = 1) {
  if (value == null) return null;
  const parts = String(value).split('~');
  return parts[index - 1] ?? null;
}

export const f = field;
export const c = component;

/** MSH-9 → { messageType, triggerEvent, structure } */
export function messageType(msg) {
  const raw = field(msg.segments[0], 9);
  if (!raw) return {};
  const [messageType, triggerEvent, structure] = String(raw).split('^');
  return { messageType, triggerEvent, structure };
}

/** HL7 timestamp (YYYYMMDD[HHMM[SS[.S]]]) → ISO, or null. */
export function parseTimestamp(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/);
  if (!m) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00'] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseHl7Date(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})(\d{2})?(\d{2})?/);
  if (!m) return null;
  return `${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}`;
}

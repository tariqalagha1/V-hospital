/** Allowlist check for the rare places where a SQL identifier is assembled into statement text. */

export class SqlIdentifierError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SqlIdentifierError';
    this.code = 'unknown_identifier';
  }
}

export function assertSqlIdentifier(value, allowed, label = 'identifier') {
  const v = String(value ?? '');
  if (!Array.isArray(allowed) || !allowed.includes(v)) {
    throw new SqlIdentifierError(`Unknown ${label}: ${v}`);
  }
  return v;
}

/**
 * Explicit conversion between a domain object and its table row (SPEC §6).
 * Both directions validate against the shared domain schema: `toRow` refuses a value that its own
 * `fromRow` could not read back, and `fromRow` makes a row written outside the mappers (or by an
 * older version) fail loudly instead of leaking a bad shape.
 */
export interface RowMapper<Domain, Row> {
  toRow(value: Domain): Row;
  fromRow(row: Row): Domain;
}

/** The part of a Zod schema the mappers need. */
export interface DomainSchema<Domain> {
  parse(value: unknown): Domain;
}

export function defineMapper<Domain, Row>(
  schema: DomainSchema<Domain>,
  convert: {
    /** Receives the value after `schema.parse` has accepted it. */
    toRow(value: Domain): Row;
    /** Every domain field must be produced; values are checked by `schema.parse`. */
    fromRow(row: Row): { [K in keyof Domain]-?: unknown };
  },
): RowMapper<Domain, Row> {
  return Object.freeze({
    toRow: (value: Domain): Row => convert.toRow(schema.parse(value)),
    fromRow: (row: Row): Domain => schema.parse(convert.fromRow(row)),
  });
}

/** Serialises a JSON column. */
export function toJson(value: unknown): string {
  return JSON.stringify(value);
}

/** Serialises a nullable JSON column; SQL NULL stays NULL. */
export function toNullableJson(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

/** Parses a JSON column; the caller validates the shape through the domain schema. */
export function fromJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

export function fromNullableJson(text: string | null): unknown {
  return text === null ? null : (JSON.parse(text) as unknown);
}

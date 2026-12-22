/** Optional, bounded literal search for authorized list read paths. */
export function parseListSearch(value: unknown): { pattern: string | null } | null {
  if (value === undefined) return { pattern: null };
  if (typeof value !== "string" || [...value].length > 100 || /\p{Cc}/u.test(value)) return null;
  const text = value.trim().normalize("NFD").replace(/\p{M}/gu, "").replace(/[đĐ]/g, "d").toLowerCase();
  return { pattern: text ? `%${text.replace(/[\\%_]/g, character => `\\${character}`)}%` : null };
}

// expression is always a source-owned column expression, never request input.
// PostgreSQL's built-in Unicode normalization avoids adding extensions/schema.
export function searchableColumn(expression: string): string {
  return String.raw`translate(regexp_replace(normalize(lower(${expression}), NFD), U&'[\0300-\036f]', '', 'g'), 'đ', 'd')`;
}
export function parsePageInteger(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

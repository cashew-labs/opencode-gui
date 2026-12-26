/** Normalize list responses from standard and paginated OpenCode servers. */
export function unwrapList<T>(value: T[] | { data: T[] } | undefined): T[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value.data)) return value.data;
  throw new Error("Invalid OpenCode list response");
}

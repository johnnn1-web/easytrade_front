import SECTORS from "./sectors.json";

const MAP = SECTORS as Record<string, string>;

/** Sector of a symbol from sectors.json; "other" when not listed. */
export function sectorOf(symbol: string): string {
  return MAP[symbol.toUpperCase()] ?? "other";
}

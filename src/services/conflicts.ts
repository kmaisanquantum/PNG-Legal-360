import type { TenantTx } from "../lib/tenant-db";

export interface ConflictMatch {
  entity: string;
  id: string;
  name: string;
  reason: string;
}

export type ConflictResult = "CLEAR" | "POTENTIAL" | "CONFLICT";

const SUFFIXES = new Set(["ltd", "limited", "pty", "inc", "incorporated", "co", "company"]);

/** Normalises company names so "Ltd" and "Limited" match for conflict purposes. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((word) => word && !SUFFIXES.has(word))
    .join(" ")
    .trim();
}

/** Searches clients, matter titles, opposing parties and named parties. */
export async function conflictMatches(
  tx: TenantTx,
  query: string,
  excludeClientId?: string
): Promise<ConflictMatch[]> {
  const term = query.trim();
  if (term.length < 2) return [];
  const ci = { contains: term, mode: "insensitive" as const };
  const [clients, matters, parties] = await Promise.all([
    tx.client.findMany({
      where: { AND: [{ id: { not: excludeClientId ?? undefined } }, { OR: [{ name: ci }, { tradingName: ci }] }] },
      take: 20,
    }),
    tx.matter.findMany({
      where: { OR: [{ title: ci }, { opposingParty: ci }, { opposingCounsel: ci }] },
      take: 20,
    }),
    tx.matterParty.findMany({ where: { name: ci }, take: 20 }),
  ]);
  const matches: ConflictMatch[] = [];
  for (const c of clients) {
    matches.push({
      entity: "Client",
      id: c.id,
      name: c.name,
      reason: normalizeName(c.name) === normalizeName(term) ? "Exact client name match" : "Similar client name",
    });
  }
  for (const m of matters) {
    matches.push({ entity: "Matter", id: m.id, name: m.title, reason: "Matter title/opposing party match" });
  }
  for (const p of parties) {
    matches.push({ entity: "MatterParty", id: p.id, name: p.name, reason: "Party name match" });
  }
  return matches;
}

export function resultFor(matches: ConflictMatch[], query: string): ConflictResult {
  if (matches.length === 0) return "CLEAR";
  return matches.some((m) => m.entity === "Client" && normalizeName(m.name) === normalizeName(query))
    ? "CONFLICT"
    : "POTENTIAL";
}

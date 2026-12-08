/**
 * A warranty length as it reads in a sentence before "warranty":
 *   "18 months" -> "an 18-month",  "1 year" -> "a 1-year",  "2 Years" -> "a 2-year".
 * Anything it doesn't recognise is returned with "a" in front, unchanged.
 */
export function warrantyPhrase(warranty: string): string {
  const w = warranty.trim();
  const m = /^(\d+)\s*-?\s*(day|week|month|year)s?$/i.exec(w);
  const phrase = m ? `${m[1]}-${m[2].toLowerCase()}` : w;
  return `${startsWithVowelSound(phrase) ? "an" : "a"} ${phrase}`;
}

// "an 8-", "an 11-", "an 18-", "an 80-" ...; otherwise by first letter.
function startsWithVowelSound(s: string): boolean {
  const num = /^(\d+)/.exec(s)?.[1];
  if (num) return num.startsWith("8") || num === "11" || num === "18";
  return /^[aeiou]/i.test(s);
}

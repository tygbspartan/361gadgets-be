import { Prisma } from "@prisma/client";
import prisma from "../config/database.config";
import { BadRequestError } from "./customError.util";
import { SlugUtil } from "./slug.util";

type Db = Prisma.TransactionClient | typeof prisma;

/*
 * Vendor public profile helpers: the page name (/vendors/<slug>) and the shop's
 * Google Maps link.
 */

const MAPS_HOSTS = /^(www\.)?(google\.[a-z.]+|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl)$/i;

/**
 * A pasted Google Maps link, or null to clear it. Only https Google Maps
 * links are accepted, so the store never links shoppers somewhere unexpected.
 */
export function cleanMapUrl(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw ?? "").trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new BadRequestError("The map link must be a full Google Maps link (starting with https://).");
  }
  const isMaps =
    url.protocol === "https:" &&
    MAPS_HOSTS.test(url.hostname) &&
    (url.hostname.includes("goo.gl") || url.hostname.startsWith("maps.") || url.pathname.startsWith("/maps") || url.searchParams.has("q"));
  if (!isMaps) {
    throw new BadRequestError("The map link must be a Google Maps link (google.com/maps or maps.app.goo.gl).");
  }
  if (text.length > 600) throw new BadRequestError("The map link is too long.");
  return text;
}

/**
 * Short share links (maps.app.goo.gl/…, goo.gl/maps/…) hide the place, so the
 * store's embedded map can't find it. Follow the redirects once, at save time,
 * and keep the full Google Maps link they lead to (it opens the same place).
 * Any failure keeps the short link as given.
 */
export async function expandMapUrl(url: string | null | undefined): Promise<string | null | undefined> {
  if (!url) return url;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return url;
  }
  if (!/(^|\.)goo\.gl$/i.test(current.hostname)) return url;
  try {
    for (let hop = 0; hop < 5; hop++) {
      const res = await fetch(current, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(4000) });
      const next = res.headers.get("location");
      if (!next) break;
      current = new URL(next, current);
      if (!/(^|\.)goo\.gl$/i.test(current.hostname)) break;
    }
    // Only keep it if it really landed on Google Maps.
    const final = current.toString();
    return /^https:\/\/(www\.)?google\.[a-z.]+\/maps|^https:\/\/maps\.google\.[a-z.]+\//i.test(final) && final.length <= 600 ? final : url;
  } catch {
    return url;
  }
}

/** Trimmed text, null when blank (clears it), undefined when not given. */
export function cleanText(raw: unknown, max: number, label: string): string | null | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.length > max) throw new BadRequestError(`${label} must be at most ${max} characters.`);
  return text;
}

/**
 * A free page name for a vendor, from the wanted text (or their company name):
 * "kathmandu-gadget-hub", then "-2", "-3"… when taken by another vendor.
 */
export async function uniqueVendorSlug(db: Db, wanted: string, exceptUserId?: number): Promise<string> {
  const base = SlugUtil.generateSlug(wanted) || "vendor";
  for (let n = 1; n < 1000; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const taken = await db.user.findFirst({
      where: { vendorSlug: slug, ...(exceptUserId ? { id: { not: exceptUserId } } : {}) },
      select: { id: true },
    });
    if (!taken) return slug;
  }
  throw new BadRequestError("Couldn't find a free page name for this vendor.");
}

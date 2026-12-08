/**
 * Fixes warranty wording written by the earlier product seeds, e.g.
 * "a 18 months warranty" -> "an 18-month warranty" and
 * "a 1 year warranty"    -> "a 1-year warranty",
 * in each product's FAQs, description and meta description. Only that phrase
 * changes; everything else is left as typed.
 *
 *   npx ts-node scripts/fix-warranty-wording.ts           # dry run: lists what would change
 *   npx ts-node scripts/fix-warranty-wording.ts --apply   # write the changes
 */
import "dotenv/config";
import { PrismaClient, Prisma } from "@prisma/client";
import { CacheService } from "../src/services/cache.service";
import { warrantyPhrase } from "../src/utils/warranty.util";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const PHRASE = /\b(an?) (\d+)[ -](day|week|month|year)s? warranty\b/gi;

const fix = (text: string) =>
  text.replace(PHRASE, (_all, article: string, n: string, unit: string) => {
    const p = warrantyPhrase(`${n} ${unit}`);
    return `${article[0] === "A" ? p[0].toUpperCase() + p.slice(1) : p} warranty`;
  });

async function main() {
  const products = await prisma.product.findMany({
    select: { id: true, name: true, faqs: true, longDescription: true, metaDescription: true },
    orderBy: { id: "asc" },
  });

  let changed = 0;
  for (const p of products) {
    const data: Prisma.ProductUpdateInput = {};
    const fields: string[] = [];

    if (Array.isArray(p.faqs)) {
      const faqs = (p.faqs as { question: string; answer: string }[]).map((f) => ({
        question: fix(f.question),
        answer: fix(f.answer),
      }));
      if (JSON.stringify(faqs) !== JSON.stringify(p.faqs)) {
        data.faqs = faqs;
        fields.push("FAQs");
      }
    }
    for (const key of ["longDescription", "metaDescription"] as const) {
      const v = p[key];
      if (v && fix(v) !== v) {
        data[key] = fix(v);
        fields.push(key);
      }
    }

    if (!fields.length) continue;
    changed++;
    console.log(`${APPLY ? "update" : "would update"} ${p.name}: ${fields.join(", ")}`);
    if (APPLY) await prisma.product.update({ where: { id: p.id }, data });
  }

  if (!APPLY) {
    console.log(`\n${changed} product${changed === 1 ? "" : "s"} would change. Re-run with --apply to write.`);
    return;
  }
  if (changed) await CacheService.invalidatePattern("products:*");
  console.log(`\nUpdated ${changed} product${changed === 1 ? "" : "s"}.`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });

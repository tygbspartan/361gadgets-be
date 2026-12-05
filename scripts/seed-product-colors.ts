/**
 * Adds the researched colours to Anker and Redragon catalogue products.
 *
 * Colours live in scripts/data/anker-products.json and redragon-products.json
 * ("colors": [{ name, hex }] plus "colorSource", where the list came from).
 * Products are matched by the SKU their seed gave them, falling back to the
 * exact product name. Run it after the product seeds; it is safe to re-run.
 *
 * For each product that has no colours yet:
 *   - creates its colours in the listed order (the first is the default);
 *   - gives every existing vendor offer a stock row per colour. The offer's
 *     current stock goes on the FIRST colour and the others start at 0, so
 *     nothing that is in stock today goes out of stock. Vendors then set the
 *     real stock per colour in My Offers;
 *   - removes cart lines for the product that have no colour chosen (checkout
 *     needs a colour once a product has colours), and reports how many.
 * Products that already have colours are left alone, so colours set by hand
 * are never replaced.
 *
 *   npx ts-node scripts/seed-product-colors.ts           # dry run
 *   npx ts-node scripts/seed-product-colors.ts --apply   # do it
 */
import "dotenv/config";
import { readFileSync } from "fs";
import path from "path";
import { PrismaClient } from "@prisma/client";
import { CacheService } from "../src/services/cache.service";
import { OfferService } from "../src/services/offer.service";
import { SlugUtil } from "../src/utils/slug.util";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");

interface Item {
  name: string;
  colors?: { name: string; hex?: string }[];
}

// Must match how each seed script builds its SKUs.
const SOURCES = [
  { file: "anker-products.json", sku: (name: string) => `ANK-${SlugUtil.generateSlug(name)}`.toUpperCase().slice(0, 64) },
  { file: "redragon-products.json", sku: (name: string) => `RDG-${SlugUtil.generateSlug(name)}`.toUpperCase() },
];

function readItems(file: string): Item[] {
  const raw = JSON.parse(readFileSync(path.join(__dirname, "data", file), "utf8"));
  return Array.isArray(raw) ? raw : raw.products;
}

async function main() {
  console.log(`Product colours${APPLY ? "" : " (dry run)"}\n`);
  let added = 0;
  let colourRows = 0;
  let cartLines = 0;
  const already: string[] = [];
  const notFound: string[] = [];

  for (const source of SOURCES) {
    for (const item of readItems(source.file).filter((i) => i.colors?.length)) {
      const sku = source.sku(item.name);
      const select = {
        id: true,
        name: true,
        _count: { select: { colors: true } },
        offers: { select: { id: true, stockQuantity: true, vendor: { select: { companyName: true } } } },
      } as const;
      const product =
        (await prisma.product.findUnique({ where: { sku }, select })) ??
        (await prisma.product.findFirst({ where: { name: item.name }, select }));

      if (!product) { notFound.push(item.name); continue; }
      if (product._count.colors > 0) { already.push(product.name); continue; }

      const colours = item.colors!;
      const loose = await prisma.cartItem.count({ where: { productId: product.id, colorId: null } });
      const stockNote = product.offers.length
        ? product.offers.map((o) => `${o.vendor.companyName ?? "vendor"}: ${o.stockQuantity} on ${colours[0].name}`).join("; ")
        : "no offers yet";
      console.log(`${APPLY ? "add" : "would add"} ${colours.map((c) => c.name).join(", ")} → ${product.name} (${stockNote}${loose ? `; ${loose} cart line(s) without a colour removed` : ""})`);
      added++;
      colourRows += colours.length;
      cartLines += loose;
      if (!APPLY) continue;

      await prisma.$transaction(async (tx) => {
        const created = [];
        for (const [i, c] of colours.entries()) {
          created.push(
            await tx.productColor.create({
              data: { productId: product.id, name: c.name, hexCode: c.hex ?? null, displayOrder: i, stockQuantity: 0 },
              select: { id: true },
            }),
          );
        }
        for (const offer of product.offers) {
          await tx.vendorOfferColor.createMany({
            data: created.map((c, i) => ({ offerId: offer.id, colorId: c.id, stockQuantity: i === 0 ? Math.max(0, offer.stockQuantity) : 0 })),
          });
          await OfferService.syncOfferStock(tx, offer.id);
        }
        if (loose) await tx.cartItem.deleteMany({ where: { productId: product.id, colorId: null } });
        await OfferService.syncProduct(tx, product.id);
      });
    }
  }

  if (APPLY && added) await CacheService.invalidatePattern("products:*");

  console.log(`\n${APPLY ? "Added" : "Would add"} ${colourRows} colour(s) to ${added} product(s)${cartLines ? `, removing ${cartLines} cart line(s) without a colour` : ""}.`);
  if (already.length) console.log(`Already have colours, left as is (${already.length}): ${already.join("; ")}`);
  if (notFound.length) console.log(`No matching product (${notFound.length}): ${notFound.join("; ")}`);
  if (!APPLY) console.log("\nDry run only. Add --apply to write.");
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); process.exit(); });

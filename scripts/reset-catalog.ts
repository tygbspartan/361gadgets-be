/**
 * Clears the catalogue so the new category tree and the seeded products can be
 * loaded fresh:
 *
 *   1. Seeded products (SKU starting DEMO-, ANK- or RDG-) are deleted, with
 *      their specs, images, colours, cart/wishlist entries and reviews.
 *      A seeded product that appears in an order can't be deleted without
 *      breaking that order's history, so it is hidden instead, and its SKU and
 *      slug get an "-old-<id>" suffix so the re-seed can create a fresh copy.
 *   2. Every other product (anything added by hand) is kept, but loses its
 *      category. Re-assign those in the admin after the new tree is in.
 *   3. Every category is deleted.
 *
 * Brands, vendors, orders and users are not touched. Everything is written in
 * one transaction: either all of it happens or none of it.
 *
 *   npx ts-node scripts/reset-catalog.ts          # dry run: shows what would happen
 *   npx ts-node scripts/reset-catalog.ts --apply  # do it
 *
 * Then: seed-categories, seed-category-seo, seed-anker-products, seed-redragon-products.
 */
import "dotenv/config";
import { rmSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { config } from "../src/config/env.config";
import { CacheService } from "../src/services/cache.service";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const SEEDED = ["DEMO-", "ANK-", "RDG-"];
const DEMO_IMAGE_DIR = path.join(path.resolve(config.uploadDir), "products", "demo");

async function main() {
  console.log(APPLY ? "APPLYING changes.\n" : "DRY RUN: nothing is written. Re-run with --apply to do it.\n");

  const seeded = await prisma.product.findMany({
    where: { OR: SEEDED.map((p) => ({ sku: { startsWith: p } })) },
    select: {
      id: true, sku: true, slug: true,
      _count: { select: { orderItems: true, images: true, reviews: true } },
    },
  });
  const inOrders = seeded.filter((p) => p._count.orderItems > 0);
  const deletable = seeded.filter((p) => p._count.orderItems === 0);
  const others = await prisma.product.count({ where: { NOT: { OR: SEEDED.map((p) => ({ sku: { startsWith: p } })) } } });
  const categories = await prisma.category.groupBy({ by: ["level"], _count: true });
  const heroLinks = await prisma.heroImage.findMany({
    where: { linkUrl: { contains: "categor" } },
    select: { id: true, linkUrl: true },
  });

  const bySource = (prefix: string) => seeded.filter((p) => p.sku?.startsWith(prefix)).length;
  console.log(`Seeded products: ${seeded.length} (demo ${bySource("DEMO-")}, Anker ${bySource("ANK-")}, Redragon ${bySource("RDG-")})`);
  console.log(`  ${APPLY ? "deleting" : "would delete"} ${deletable.length}`);
  console.log(`  ${APPLY ? "hiding" : "would hide"} ${inOrders.length} that appear in orders (kept for order history)`);
  const images = deletable.reduce((a, p) => a + p._count.images, 0);
  const reviews = deletable.reduce((a, p) => a + p._count.reviews, 0);
  if (images) console.log(`  WARNING: ${images} photos on these products will be removed (re-upload them after seeding)`);
  if (reviews) console.log(`  WARNING: ${reviews} reviews on these products will be removed`);
  console.log(`Other products (added by hand): ${others}, kept but ${APPLY ? "moved" : "would be moved"} to no category`);
  console.log(
    `Categories: ${APPLY ? "deleting" : "would delete"} ${categories.reduce((a, c) => a + c._count, 0)} ` +
      `(${categories.sort((a, b) => a.level - b.level).map((c) => `level ${c.level}: ${c._count}`).join(", ")})`
  );
  if (heroLinks.length) {
    console.log(`\nHero banners linking to a category (update their links in the admin after seeding):`);
    for (const h of heroLinks) console.log(`  banner ${h.id}: ${h.linkUrl}`);
  }
  if (!APPLY) return;

  await prisma.$transaction(
    async (tx) => {
      for (const p of inOrders) {
        await tx.product.update({
          where: { id: p.id },
          data: { isActive: false, categoryId: null, sku: `${p.sku}-OLD-${p.id}`, slug: `${p.slug}-old-${p.id}` },
        });
      }
      await tx.product.deleteMany({ where: { id: { in: deletable.map((p) => p.id) } } });
      await tx.product.updateMany({ where: { categoryId: { not: null } }, data: { categoryId: null } });
      for (const level of [3, 2, 1]) await tx.category.deleteMany({ where: { level } });
      await tx.category.deleteMany({}); // anything left with an unexpected level
    },
    { timeout: 120_000 }
  );

  // The demo seed's generated photos, once no demo product uses them.
  if (!inOrders.some((p) => p.sku?.startsWith("DEMO-"))) rmSync(DEMO_IMAGE_DIR, { recursive: true, force: true });

  await CacheService.invalidatePattern("products:*");
  await CacheService.invalidatePattern("categories:*");
  console.log("\nDone. Now run seed-categories, seed-category-seo, seed-anker-products and seed-redragon-products.");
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

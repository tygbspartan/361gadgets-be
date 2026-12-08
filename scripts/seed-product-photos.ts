/**
 * Adds downloaded product photos to catalogue products.
 *
 * Reads <dir>/manifest.json, a list of { brand, model, name, files: [{ file, alt? }] }
 * where each file is a WebP image relative to <dir>. Each entry is matched to
 * a product by the SKU its seed gave it ("ANK-<name>" for Anker, "RDG-<name>"
 * for Redragon), falling back to the exact product name.
 *
 * Images are stored the same way an admin upload is (local disk in
 * production, Supabase Storage otherwise). The first photo becomes the main
 * one. Products that already have any photo are skipped, so this is safe to
 * re-run and never replaces photos added by hand.
 *
 *   npx ts-node scripts/seed-product-photos.ts --dir ../product-images           # dry run
 *   npx ts-node scripts/seed-product-photos.ts --dir ../product-images --apply   # do it
 */
import "dotenv/config";
import { promises as fs } from "fs";
import path from "path";
import { PrismaClient } from "@prisma/client";
import { StorageService } from "../src/services/storage.service";
import { CacheService } from "../src/services/cache.service";
import { SlugUtil } from "../src/utils/slug.util";
import { config } from "../src/config/env.config";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const dirArg = process.argv.indexOf("--dir");
const DIR = path.resolve(dirArg > -1 ? process.argv[dirArg + 1] : "product-images");

interface Entry {
  brand: string;
  model: string;
  name: string;
  files?: { file: string; alt?: string }[];
}

// Must match how each seed script builds its SKUs.
function skuFor(e: Entry): string | null {
  const slug = SlugUtil.generateSlug(e.name);
  if (e.brand === "Anker") return `ANK-${slug}`.toUpperCase().slice(0, 64);
  if (e.brand === "Redragon") return `RDG-${slug}`.toUpperCase();
  return null;
}

async function main() {
  const manifest: Entry[] = JSON.parse(await fs.readFile(path.join(DIR, "manifest.json"), "utf8"));
  const withPhotos = manifest.filter((e) => e.files?.length);
  console.log(
    config.nodeEnv === "production"
      ? `Photos will be saved in ${path.resolve(config.uploadDir)}/products and served from ${config.publicBaseUrl}/uploads/products`
      : `NODE_ENV is ${config.nodeEnv}: photos will go to Supabase Storage (dev), not the live server`,
  );
  console.log(`${withPhotos.length} product(s) in the manifest have photos${APPLY ? "" : " (dry run)"}\n`);

  let added = 0;
  let photos = 0;
  const skipped: string[] = [];
  const notFound: string[] = [];

  for (const e of withPhotos) {
    const sku = skuFor(e);
    const product =
      (sku && (await prisma.product.findUnique({ where: { sku }, select: { id: true, name: true, _count: { select: { images: true } } } }))) ||
      (await prisma.product.findFirst({ where: { name: e.name }, select: { id: true, name: true, _count: { select: { images: true } } } }));

    if (!product) { notFound.push(`${e.brand} ${e.model} – ${e.name}`); continue; }
    if (product._count.images > 0) { skipped.push(product.name); continue; }

    const files = e.files!;
    console.log(`${APPLY ? "add" : "would add"} ${files.length} photo(s): ${product.name}`);
    if (!APPLY) { added++; photos += files.length; continue; }

    const rows = [];
    for (const [i, f] of files.entries()) {
      const buffer = await fs.readFile(path.join(DIR, f.file));
      const imageUrl = await StorageService.uploadImage(
        { buffer, originalname: `${e.model}-${i + 1}.webp`, mimetype: "image/webp", size: buffer.length } as Express.Multer.File,
        "products",
      );
      rows.push({
        productId: product.id,
        imageUrl,
        // "photo 2" tells Google nothing: use the manifest's description of
        // the shot when it has one, else the product name (edit it in Admin).
        altText: f.alt?.trim() ? `${product.name}, ${f.alt.trim()}`.slice(0, 191) : product.name,
        isPrimary: i === 0,
        displayOrder: i,
      });
    }
    await prisma.productImage.createMany({ data: rows });
    added++;
    photos += rows.length;
  }

  if (APPLY && added) await CacheService.invalidatePattern("products:*");

  console.log(`\n${APPLY ? "Added" : "Would add"} ${photos} photo(s) to ${added} product(s).`);
  if (skipped.length) console.log(`Skipped ${skipped.length} that already have photos: ${skipped.join("; ")}`);
  if (notFound.length) console.log(`No matching product for ${notFound.length}: ${notFound.join("; ")}`);
  if (!APPLY) console.log("\nDry run only. Add --apply to upload.");
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); process.exit(); });

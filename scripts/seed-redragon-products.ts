/**
 * Loads the Redragon catalogue from scripts/data/redragon-products.json:
 *
 *   1. Finds the Anker vendor (the same vendor sells Redragon). It must already
 *      exist: run seed-anker-products.ts --apply first.
 *   2. Makes sure the Redragon brand exists, is active and is owned by that
 *      vendor. Other brands are not touched.
 *   3. Creates the products, owned by the vendor: price, specs (+ a Model and
 *      a Warranty row), description, SEO title and description, and a warranty
 *      FAQ. No photos: add them in the admin.
 *
 * Products are matched by SKU ("RDG-<name>"), so re-running only adds what's
 * missing and never touches products already created. A product whose category
 * slug doesn't exist yet is skipped and listed: run seed-categories first.
 *
 *   npx ts-node scripts/seed-redragon-products.ts          # dry run: shows what would happen
 *   npx ts-node scripts/seed-redragon-products.ts --apply  # do it
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient, Prisma } from "@prisma/client";
import { CacheService } from "../src/services/cache.service";
import { SlugUtil } from "../src/utils/slug.util";
import { warrantyPhrase } from "../src/utils/warranty.util";
import { ROLES } from "../src/constants/roles.constants";

// ── Vendor ───────────────────────────────────────────────────────────────────
// Redragon is sold by the same vendor as Anker, so this uses that existing
// account: the email in ANKER_VENDOR_EMAIL (or type it here). No password is
// needed, and no account is created. Run seed-anker-products.ts first.
const VENDOR_EMAIL = process.env.ANKER_VENDOR_EMAIL || "";

// Stock given to each new product. Set the real numbers in the admin.
const DEFAULT_STOCK = 10;

const BRAND = {
  slug: "redragon",
  name: "Redragon",
  description: "Redragon makes gaming keyboards, mice, headsets and desk accessories at budget-friendly prices.",
  metaTitle: "Redragon Price in Nepal: Keyboards, Mice, Headsets",
  metaDescription:
    "Buy genuine Redragon gaming keyboards, mice and headsets in Nepal at 361 Gadgets, with cash on delivery and delivery to every district.",
};

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const SKU_PREFIX = "RDG-";

interface ProductData {
  name: string;
  model: string | null;
  category: string;
  price: number;
  originalPrice: number | null;
  warranty: string;
  shortDescription: string;
  description: string;
  specifications: { key: string; value: string }[];
  metaTitle: string;
  metaDescription: string;
  note?: string;
}
interface BrandSeo {
  slug: string;
  seoContent: string;
  faqs: { question: string; answer: string }[];
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(path.join(__dirname, "data", file), "utf8")) as T;
const isEmpty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && !v.trim());
const log = (msg: string) => console.log(msg);

async function vendorId(): Promise<number> {
  const email = VENDOR_EMAIL.trim().toLowerCase();
  if (!email) throw new Error("Set ANKER_VENDOR_EMAIL (or VENDOR_EMAIL at the top of this script) to the Anker vendor's email.");
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true } });
  if (!user) throw new Error(`No account for ${email}. Run seed-anker-products.ts --apply first to create the vendor.`);
  if (user.role !== ROLES.ADMIN) throw new Error(`${email} has role "${user.role}", not a vendor.`);
  log(`Vendor: ${email} (user ${user.id}), the Anker vendor.`);
  return user.id;
}

/** Returns the Redragon brand id (null in a dry run when it would be created). */
async function setUpBrand(ownerId: number | null): Promise<number | null> {
  const guide = readJson<BrandSeo[]>("brand-seo.json").find((s) => s.slug === BRAND.slug);
  const brands = await prisma.brand.findMany({
    select: {
      id: true, slug: true, name: true, isActive: true, ownerId: true, description: true,
      metaTitle: true, metaDescription: true, seoContent: true, faqs: true,
    },
  });
  const b = brands.find((x) => x.slug === BRAND.slug) ?? brands.find((x) => SlugUtil.generateSlug(x.name) === BRAND.slug);
  if (b && b.ownerId && ownerId && b.ownerId !== ownerId) {
    throw new Error(`${b.name} is owned by another vendor (user ${b.ownerId}). Reassign it in Admin -> Brands first.`);
  }

  // Only empty fields are filled, so copy written in the admin is kept.
  const fill = {
    description: BRAND.description,
    metaTitle: BRAND.metaTitle,
    metaDescription: BRAND.metaDescription,
    seoContent: guide?.seoContent,
    faqs: guide?.faqs as Prisma.InputJsonValue | undefined,
  };
  const data: Prisma.BrandUncheckedUpdateInput = { isActive: true };
  for (const [k, v] of Object.entries(fill)) {
    if (v !== undefined && isEmpty(b?.[k as keyof typeof b])) (data as Record<string, unknown>)[k] = v;
  }
  // Brands are no longer owned: any vendor can sell any brand.

  log("\nBrand:");
  if (b) {
    const changes = Object.keys(data).filter(
      (k) => !(k === "isActive" && b.isActive) && !(k === "ownerId" && b.ownerId === ownerId)
    );
    log(`  ${b.name}: exists${changes.length ? `, ${APPLY ? "setting" : "would set"} ${changes.join(", ")}` : ", nothing to change"}`);
    if (APPLY && changes.length) await prisma.brand.update({ where: { id: b.id }, data });
    return b.id;
  }
  log(`  ${BRAND.name}: ${APPLY ? "creating" : "would create"} (owned by the vendor)`);
  if (!APPLY) return null;
  const created = await prisma.brand.create({
    data: { ...(data as Prisma.BrandUncheckedCreateInput), name: BRAND.name, slug: BRAND.slug },
    select: { id: true },
  });
  return created.id;
}

async function seedProducts(ownerId: number | null, brandId: number | null) {
  const { products } = readJson<{ products: ProductData[] }>("redragon-products.json");
  const categories = await prisma.category.findMany({ where: { level: 3 }, select: { id: true, slug: true } });
  const existing = await prisma.product.findMany({ select: { slug: true, sku: true } });
  const takenSlugs = existing.map((p) => p.slug);
  const takenSkus = new Set(existing.map((p) => p.sku));

  let created = 0;
  const already: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];

  for (const p of products) {
    const sku = `${SKU_PREFIX}${SlugUtil.generateSlug(p.name)}`.toUpperCase();
    if (takenSkus.has(sku)) { already.push(p.name); continue; }
    const cat = categories.find((c) => c.slug === p.category);
    if (!cat) { skipped.push(`${p.name} (no category "${p.category}")`); continue; }

    const slug = SlugUtil.makeUniqueSlug(SlugUtil.generateSlug(p.name), takenSlugs);
    takenSlugs.push(slug);
    takenSkus.add(sku);
    created++;
    if (p.note) notes.push(`${p.name}: ${p.note}`);
    if (!APPLY || !ownerId || !brandId) continue;

    const specs = p.specifications.filter((s) => !["warranty", "model"].includes(s.key.toLowerCase()));
    await prisma.product.create({
      data: {
        name: p.name,
        slug,
        sku,
        brandId,
        categoryId: cat.id,
        price: p.price,
        originalPrice: p.originalPrice && p.originalPrice > p.price ? p.originalPrice : undefined,
        stockQuantity: DEFAULT_STOCK,
        longDescription: p.description,
        metaTitle: p.metaTitle,
        metaDescription: p.metaDescription,
        faqs: [
          {
            question: `Does the ${p.name} come with a warranty?`,
            answer: `Yes, it comes with ${warrantyPhrase(p.warranty)} warranty. Keep your bill and the warranty card, as you will need them for any warranty claim.`,
          },
        ],
        isActive: true,
        // Sold through the vendor offer (price/stock above are its summary).
        offers: {
          create: {
            vendorId: ownerId,
            price: p.price,
            originalPrice: p.originalPrice && p.originalPrice > p.price ? p.originalPrice : undefined,
            stockQuantity: DEFAULT_STOCK,
          },
        },
        specifications: {
          create: [
            ...(p.model ? [{ key: "Model", value: p.model }] : []),
            ...specs,
            { key: "Warranty", value: p.warranty },
          ],
        },
      },
    });
  }

  if (already.length) log(`\nAlready seeded, left as is (${already.length}): ${already.join(", ")}`);
  if (skipped.length) log(`\nSkipped, category missing (${skipped.length}). Run seed-categories first:\n  ${skipped.join("\n  ")}`);
  if (notes.length) log(`\nCheck before selling (${notes.length}):\n  ${notes.join("\n  ")}`);
  log(`\n${APPLY ? "Created" : "Would create"} ${created} products, ${DEFAULT_STOCK} in stock each, no photos.`);
}

async function main() {
  log(APPLY ? "APPLYING changes.\n" : "DRY RUN: nothing is written. Re-run with --apply to do it.\n");
  const ownerId = await vendorId();
  const brandId = await setUpBrand(ownerId);
  await seedProducts(ownerId, brandId);
  if (APPLY) {
    await CacheService.invalidatePattern("brands:*");
    await CacheService.invalidatePattern("products:*");
  }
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

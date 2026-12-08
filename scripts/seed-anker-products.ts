/**
 * Loads the Anker catalogue (Anker, soundcore, eufy and Nebula products, all
 * under the Anker brand) and sets up the brands:
 *
 *   1. Creates the vendor account below if it doesn't exist yet (a vendor is
 *      role "admin"). If it already exists, it is used as is and its password
 *      is NOT changed.
 *   2. Makes sure the brands Anker, Redragon and Insta360 exist and are active.
 *      Anker and Redragon are given to the vendor. Insta360 stays unassigned.
 *   3. Sets every OTHER brand to inactive (nothing is deleted).
 *   4. Creates the products from scripts/data/anker-products.json, owned by the
 *      vendor: price, specs (+ a Warranty row), description, SEO title and
 *      description, and a warranty FAQ. No photos: add them in the admin.
 *
 * Products are matched by SKU ("ANK-<name>"), so re-running only adds what's
 * missing and never touches products already created. Products whose category
 * is null in the JSON (or whose category slug doesn't exist) are skipped and
 * listed. Set a category in the JSON and re-run to add them.
 *
 *   npx ts-node scripts/seed-anker-products.ts          # dry run: shows what would happen
 *   npx ts-node scripts/seed-anker-products.ts --apply  # do it
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient, Prisma } from "@prisma/client";
import { AuthService } from "../src/services/auth.service";
import { CacheService } from "../src/services/cache.service";
import { SlugUtil } from "../src/utils/slug.util";
import { warrantyPhrase } from "../src/utils/warranty.util";
import { ROLES } from "../src/constants/roles.constants";

// ── Vendor login ─────────────────────────────────────────────────────────────
// Fill these in, or leave them empty and set ANKER_VENDOR_EMAIL and
// ANKER_VENDOR_PASSWORD in .env. Don't commit a real password: clear it again
// after running. The password is only used when the account is created.
const VENDOR = {
  email: process.env.ANKER_VENDOR_EMAIL || "",
  password: process.env.ANKER_VENDOR_PASSWORD || "",
  companyName: process.env.ANKER_VENDOR_COMPANY || "Anker",
  phone: process.env.ANKER_VENDOR_PHONE || undefined,
};

// Stock given to each new product. Set the real numbers in the admin.
const DEFAULT_STOCK = 10;

// The only brands left active. Anker and Redragon are owned by the vendor above.
const ACTIVE_BRANDS = [
  {
    slug: "anker",
    name: "Anker",
    ownedByVendor: true,
    description:
      "Anker makes chargers, power banks and cables, and also owns soundcore (audio), eufy (smart home) and Nebula (projectors).",
    metaTitle: "Anker Price in Nepal: Chargers, Power Banks, Soundcore",
    metaDescription:
      "Buy genuine Anker power banks, chargers and cables, soundcore earbuds and speakers, eufy smart home and Nebula projectors in Nepal at 361 Gadgets.",
  },
  {
    slug: "redragon",
    name: "Redragon",
    ownedByVendor: true,
    description: "Redragon makes gaming keyboards, mice, headsets and desk accessories at budget-friendly prices.",
    metaTitle: "Redragon Price in Nepal: Keyboards, Mice, Headsets",
    metaDescription:
      "Buy genuine Redragon gaming keyboards, mice and headsets in Nepal at 361 Gadgets, with cash on delivery and delivery to every district.",
  },
  {
    slug: "insta360",
    name: "Insta360",
    ownedByVendor: false,
    description: "Insta360 makes 360-degree cameras, action cameras and accessories for travel, sports and creators.",
    metaTitle: "Insta360 Price in Nepal: 360 and Action Cameras",
    metaDescription:
      "Buy genuine Insta360 360-degree and action cameras and accessories in Nepal at 361 Gadgets, with cash on delivery and delivery to every district.",
  },
];

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const SKU_PREFIX = "ANK-";

interface ProductData {
  name: string;
  line: string;
  model: string;
  category: string | null;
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

async function vendorId(): Promise<number | null> {
  const email = VENDOR.email.trim().toLowerCase();
  if (!email) throw new Error("Set the vendor email (VENDOR at the top of this script, or ANKER_VENDOR_EMAIL).");
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true } });
  if (user) {
    if (user.role !== ROLES.ADMIN) throw new Error(`${email} exists with role "${user.role}", not a vendor. Use another email.`);
    log(`Vendor: ${email} already exists (user ${user.id}), using it. Password not changed.`);
    return user.id;
  }
  if (VENDOR.password.length < 6) throw new Error("Set a vendor password of at least 6 characters.");
  log(`Vendor: ${APPLY ? "creating" : "would create"} ${email} (${VENDOR.companyName}).`);
  if (!APPLY) return null;
  const created = await prisma.user.create({
    data: {
      email,
      passwordHash: await AuthService.hashPassword(VENDOR.password),
      companyName: VENDOR.companyName,
      firstName: VENDOR.companyName,
      phone: VENDOR.phone,
      role: ROLES.ADMIN,
      isEmailVerified: true,
      isActive: true,
    },
    select: { id: true },
  });
  return created.id;
}

/** Returns the Anker brand id (null in a dry run when it would be created). */
async function setUpBrands(ownerId: number | null): Promise<number | null> {
  const seo = readJson<BrandSeo[]>("brand-seo.json");
  const brands = await prisma.brand.findMany({
    select: {
      id: true, slug: true, name: true, isActive: true, ownerId: true, description: true,
      metaTitle: true, metaDescription: true, seoContent: true, faqs: true,
    },
  });
  const keep = new Set<number>();
  let ankerId: number | null = null;

  log("\nBrands kept active:");
  for (const def of ACTIVE_BRANDS) {
    const b = brands.find((x) => x.slug === def.slug) ?? brands.find((x) => SlugUtil.generateSlug(x.name) === def.slug);
    const guide = seo.find((s) => s.slug === def.slug);
    if (b && def.ownedByVendor && b.ownerId && ownerId && b.ownerId !== ownerId) {
      throw new Error(`${b.name} is owned by another vendor (user ${b.ownerId}). Reassign it in Admin -> Brands first.`);
    }
    // Only empty fields are filled, so copy written in the admin is kept.
    const fill = {
      description: def.description,
      metaTitle: def.metaTitle,
      metaDescription: def.metaDescription,
      seoContent: guide?.seoContent,
      faqs: guide?.faqs as Prisma.InputJsonValue | undefined,
    };
    const data: Prisma.BrandUncheckedUpdateInput = { isActive: true };
    for (const [k, v] of Object.entries(fill)) {
      if (v !== undefined && isEmpty(b?.[k as keyof typeof b])) (data as Record<string, unknown>)[k] = v;
    }
    // Brands are no longer owned: any vendor can sell any brand.

    if (b) {
      keep.add(b.id);
      const changes = Object.keys(data).filter((k) => !(k === "isActive" && b.isActive) && !(k === "ownerId" && b.ownerId === ownerId));
      log(`  ${b.name}: exists${changes.length ? `, ${APPLY ? "setting" : "would set"} ${changes.join(", ")}` : ", nothing to change"}`);
      if (APPLY && changes.length) await prisma.brand.update({ where: { id: b.id }, data });
      if (def.slug === "anker") ankerId = b.id;
    } else {
      log(`  ${def.name}: ${APPLY ? "creating" : "would create"}${def.ownedByVendor ? " (owned by the vendor)" : ""}`);
      if (APPLY) {
        const created = await prisma.brand.create({
          data: { ...(data as Prisma.BrandUncheckedCreateInput), name: def.name, slug: def.slug },
          select: { id: true },
        });
        keep.add(created.id);
        if (def.slug === "anker") ankerId = created.id;
      }
    }
  }

  const deactivate = brands.filter((b) => !keep.has(b.id) && b.isActive);
  log(`\nOther brands ${APPLY ? "set" : "to set"} inactive (${deactivate.length}): ${deactivate.map((b) => b.name).join(", ") || "none"}`);
  if (APPLY && deactivate.length) {
    await prisma.brand.updateMany({ where: { id: { in: deactivate.map((b) => b.id) } }, data: { isActive: false } });
  }
  return ankerId;
}

async function seedProducts(ownerId: number | null, brandId: number | null) {
  const { products } = readJson<{ products: ProductData[] }>("anker-products.json");
  const categories = await prisma.category.findMany({ where: { level: 3 }, select: { id: true, slug: true } });
  const existing = await prisma.product.findMany({ select: { slug: true, sku: true } });
  const takenSlugs = existing.map((p) => p.slug);
  const takenSkus = new Set(existing.map((p) => p.sku));

  let created = 0;
  const already: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];

  for (const p of products) {
    const sku = `${SKU_PREFIX}${SlugUtil.generateSlug(p.name)}`.toUpperCase().slice(0, 64);
    if (takenSkus.has(sku)) { already.push(p.name); continue; }
    const cat = p.category ? categories.find((c) => c.slug === p.category) : undefined;
    if (!cat) { skipped.push(`${p.name} (${p.category ? `no category "${p.category}"` : "no category set"})`); continue; }

    const slug = SlugUtil.makeUniqueSlug(SlugUtil.generateSlug(p.name), takenSlugs);
    takenSlugs.push(slug);
    takenSkus.add(sku);
    created++;
    if (p.note) notes.push(`${p.name}: ${p.note}`);
    if (!APPLY || !ownerId || !brandId) continue;

    const specs = p.specifications.filter((s) => s.key.toLowerCase() !== "warranty");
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
            { key: "Model", value: p.model },
            ...specs,
            { key: "Warranty", value: p.warranty },
          ],
        },
      },
    });
  }

  if (already.length) log(`\nAlready seeded, left as is (${already.length}): ${already.join(", ")}`);
  if (skipped.length) log(`\nSkipped, no category (${skipped.length}):\n  ${skipped.join("\n  ")}`);
  if (notes.length) log(`\nCheck before selling:\n  ${notes.join("\n  ")}`);
  log(`\n${APPLY ? "Created" : "Would create"} ${created} products, ${DEFAULT_STOCK} in stock each, no photos.`);
}

async function main() {
  log(APPLY ? "APPLYING changes.\n" : "DRY RUN: nothing is written. Re-run with --apply to do it.\n");
  const ownerId = await vendorId();
  const brandId = await setUpBrands(ownerId);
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

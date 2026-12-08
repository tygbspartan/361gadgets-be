/**
 * Loads the Insta360 catalogue from scripts/data/insta360-products.json: one
 * product per bundle / kit / card size, sold by the same vendor as Anker and
 * Redragon (the account in ANKER_VENDOR_EMAIL; it must already exist).
 *
 * For each product: name, category, price (and the crossed-out price where the
 * data has one), description, country of origin, badges, specs (Model first,
 * Warranty last), SEO title and description, FAQs (plus a warranty FAQ), its
 * colours, and the vendor's offer. No photos: add them in the admin.
 *
 * Stock starts at 0 so nothing is sold before you've counted it: set the real
 * stock in My Offers, or pass --stock=N to give each product (each colour, for
 * products with colours) N units.
 *
 * Products are matched by SKU ("I360-<name>"), so re-running only adds what's
 * missing and never changes products already created. A product whose category
 * doesn't exist is skipped and listed.
 *
 *   npx ts-node scripts/seed-insta360-products.ts                    # dry run
 *   npx ts-node scripts/seed-insta360-products.ts --apply            # do it
 *   npx ts-node scripts/seed-insta360-products.ts --apply --stock=5  # with stock
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient, Prisma } from "@prisma/client";
import { CacheService } from "../src/services/cache.service";
import { OfferService } from "../src/services/offer.service";
import { SlugUtil } from "../src/utils/slug.util";
import { warrantyPhrase } from "../src/utils/warranty.util";
import { ROLES } from "../src/constants/roles.constants";
import { faqsSchema } from "../src/validators/schemas";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const STOCK = Math.max(0, Number(process.argv.find((a) => a.startsWith("--stock="))?.split("=")[1] ?? 0) || 0);
const SKU_PREFIX = "I360-";
const VENDOR_EMAIL = (process.env.ANKER_VENDOR_EMAIL || "").trim().toLowerCase();

interface ProductData {
  name: string;
  model: string;
  category: string;
  price: number;
  originalPrice: number | null;
  warranty: string;
  countryOfOrigin?: string;
  badges?: string[];
  description: string;
  specifications: { key: string; value: string }[];
  faqs?: { question: string; answer: string }[];
  metaTitle: string;
  metaDescription: string;
  colors?: { name: string; hex?: string }[];
  note?: string;
}

const log = (msg: string) => console.log(msg);
export const insta360Sku = (name: string) => `${SKU_PREFIX}${SlugUtil.generateSlug(name)}`.toUpperCase().slice(0, 64);

async function main() {
  log(`${APPLY ? "APPLYING changes" : "DRY RUN: nothing is written. Re-run with --apply to do it"}. Stock per product/colour: ${STOCK}.\n`);

  if (!VENDOR_EMAIL) throw new Error("Set ANKER_VENDOR_EMAIL in .env: Insta360 is sold by the Anker and Redragon vendor.");
  const vendor = await prisma.user.findUnique({ where: { email: VENDOR_EMAIL }, select: { id: true, role: true, isActive: true, companyName: true } });
  if (!vendor) throw new Error(`No account ${VENDOR_EMAIL}. Run seed-anker-products first, or fix ANKER_VENDOR_EMAIL.`);
  if (vendor.role !== ROLES.ADMIN) throw new Error(`${VENDOR_EMAIL} is "${vendor.role}", not a vendor.`);
  if (!vendor.isActive) log(`Warning: the vendor account is deactivated, so these products won't be buyable until it's reactivated.`);
  log(`Vendor: ${vendor.companyName ?? VENDOR_EMAIL} (user ${vendor.id})`);

  const brand = await prisma.brand.findFirst({ where: { slug: "insta360" }, select: { id: true, isActive: true } });
  if (!brand) throw new Error('No brand with slug "insta360". Create it in Admin -> Brands, or run seed-anker-products.');
  if (!brand.isActive) {
    log(`Brand Insta360 is inactive: ${APPLY ? "activating" : "would activate"} it.`);
    if (APPLY) await prisma.brand.update({ where: { id: brand.id }, data: { isActive: true } });
  }

  const { products } = JSON.parse(readFileSync(path.join(__dirname, "data", "insta360-products.json"), "utf8")) as { products: ProductData[] };
  const categories = await prisma.category.findMany({ where: { level: 3 }, select: { id: true, slug: true } });
  const existing = await prisma.product.findMany({ select: { slug: true, sku: true } });
  const takenSlugs = existing.map((p) => p.slug);
  const takenSkus = new Set(existing.map((p) => p.sku));

  const created: string[] = [];
  const already: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];

  for (const p of products) {
    const sku = insta360Sku(p.name);
    if (takenSkus.has(sku)) { already.push(p.name); continue; }
    const cat = categories.find((c) => c.slug === p.category);
    if (!cat) { skipped.push(`${p.name} (no category "${p.category}")`); continue; }

    const faqs = [
      ...(p.faqs ?? []),
      {
        question: `Does the ${p.name} come with a warranty?`,
        answer: `Yes, it comes with ${warrantyPhrase(p.warranty)} warranty. Keep your bill and the warranty card, as you will need them for any warranty claim.`,
      },
    ];
    const faqCheck = faqsSchema.safeParse(faqs);
    if (!faqCheck.success) { skipped.push(`${p.name} (FAQs not valid: ${faqCheck.error.issues[0]?.message})`); continue; }

    const slug = SlugUtil.makeUniqueSlug(SlugUtil.generateSlug(p.name), takenSlugs);
    takenSlugs.push(slug);
    takenSkus.add(sku);
    const colours = p.colors ?? [];
    created.push(`${p.name}  Rs ${p.price.toLocaleString("en-IN")}${colours.length ? `  [${colours.map((c) => c.name).join(", ")}]` : ""}  -> ${p.category}`);
    if (p.note) notes.push(`${p.name}: ${p.note}`);
    if (!APPLY) continue;

    const originalPrice = p.originalPrice && p.originalPrice > p.price ? p.originalPrice : undefined;
    const specs = p.specifications.filter((s) => !["warranty", "model"].includes(s.key.toLowerCase()));

    await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          name: p.name,
          slug,
          sku,
          brandId: brand.id,
          categoryId: cat.id,
          price: p.price,
          originalPrice,
          stockQuantity: 0,
          longDescription: p.description,
          countryOfOrigin: p.countryOfOrigin,
          badges: p.badges?.length ? JSON.stringify(p.badges) : null,
          metaTitle: p.metaTitle,
          metaDescription: p.metaDescription,
          faqs: faqCheck.data as Prisma.InputJsonValue,
          isActive: true,
          specifications: {
            create: [{ key: "Model", value: p.model }, ...specs, { key: "Warranty", value: p.warranty }],
          },
        },
        select: { id: true },
      });
      const colourRows = [];
      for (const [i, c] of colours.entries()) {
        colourRows.push(
          await tx.productColor.create({
            data: { productId: product.id, name: c.name, hexCode: c.hex ?? null, displayOrder: i, stockQuantity: 0 },
            select: { id: true },
          }),
        );
      }
      const offer = await tx.vendorOffer.create({
        data: {
          productId: product.id,
          vendorId: vendor.id,
          price: p.price,
          originalPrice,
          stockQuantity: colourRows.length ? STOCK * colourRows.length : STOCK,
          isActive: true,
        },
        select: { id: true },
      });
      if (colourRows.length) {
        await tx.vendorOfferColor.createMany({
          data: colourRows.map((c) => ({ offerId: offer.id, colorId: c.id, stockQuantity: STOCK })),
        });
      }
      // Product price/stock summary (and colour stock) follow the offer.
      await OfferService.syncProduct(tx, product.id);
    });
  }

  if (APPLY && created.length) await CacheService.invalidatePattern("products:*");

  log(`\n${APPLY ? "Created" : "Would create"} ${created.length} product(s):\n  ${created.join("\n  ") || "none"}`);
  if (already.length) log(`\nAlready there, left as is (${already.length}): ${already.join("; ")}`);
  if (skipped.length) log(`\nSkipped (${skipped.length}):\n  ${skipped.join("\n  ")}`);
  if (notes.length) log(`\nCheck with your supplier before selling:\n  ${notes.join("\n  ")}`);
  if (APPLY && created.length) log(`\nNext: add photos in Admin -> Products${STOCK ? "" : ", and set stock in My Offers (it starts at 0)"}.`);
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

import { Request, Response, NextFunction } from "express";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { parseId, parseIntParam } from "../utils/parseId.util";
import { SlugUtil } from "../utils/slug.util";
import { JsonUtil } from "../utils/json.util";
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from "../utils/customError.util";
import {
  CreateProductRequest,
  ProductImageRequest,
  ProductSpecificationRequest,
  UpdateProductRequest,
} from "../types/product.types";
import { StorageService } from "../services/storage.service";
import { CacheService, TTL } from "../services/cache.service";
import { parsePagination, parseLimit } from "../utils/pagination.util";
import { JwtPayload } from "../types/auth.types";
import { assertOwnership } from "../utils/ownership.util";
import { ROLES } from "../constants/roles.constants";
import { Prisma } from "@prisma/client";
import { OfferService, SELLABLE_OFFER } from "../services/offer.service";

// The cheapest in-stock offer a customer can buy (product cards add this one,
// matching the "From Rs X" they show).
const CHEAPEST_OFFER = {
  where: { ...SELLABLE_OFFER, stockQuantity: { gt: 0 } },
  orderBy: [{ price: "asc" as const }, { id: "asc" as const }],
  take: 1,
  select: { id: true },
};
function withCheapestOffer<T extends { offers: { id: number }[] }>(p: T) {
  const { offers, ...rest } = p;
  return { ...rest, cheapestOfferId: offers[0]?.id ?? null };
}

// Image alt text as typed in the admin: trimmed and cut to fit the column
// (VARCHAR 191). Empty means "use the product name".
const cleanAltText = (alt: unknown) =>
  typeof alt === "string" ? alt.trim().slice(0, 191) : "";

// Helper function to parse JSON fields
const parseProductArrays = (product: any) => {
  return { ...product };
};

// ── Color variant helpers ─────────────────────────────────────────────────
import type { ProductColorRequest } from "../types/product.types";
import { faqsForDb } from "../utils/faqs.util";

/*
 * Bring a product's colour variants in line with `colors`. Existing colours
 * are matched by id, else by name (case-insensitive), and updated in place, so
 * their ids — and with them vendors' per-colour stock, cart lines and order
 * history — survive an edit. New names are created; colours left out are
 * deleted (which removes vendors' stock for that colour). Colour stock itself
 * is a summary of the offers and is not taken from the request.
 */
async function syncProductColors(
  tx: Prisma.TransactionClient,
  productId: number,
  colors: ProductColorRequest[],
): Promise<void> {
  const existing = await tx.productColor.findMany({ where: { productId }, select: { id: true, name: true } });
  const byId = new Map(existing.map((c) => [c.id, c]));
  const byName = new Map(existing.map((c) => [c.name.trim().toLowerCase(), c]));
  const kept = new Set<number>();

  for (const [i, c] of colors.entries()) {
    const fields = {
      name: c.name.trim(),
      hexCode: c.hexCode?.trim() || null,
      sku: c.sku?.trim() || null,
      imageUrl: c.imageUrl?.trim() || null,
      displayOrder: c.displayOrder ?? i,
    };
    const match = (c.id && byId.get(c.id)) || byName.get(fields.name.toLowerCase());
    if (match && !kept.has(match.id)) {
      kept.add(match.id);
      await tx.productColor.update({ where: { id: match.id }, data: fields });
    } else {
      const created = await tx.productColor.create({ data: { ...fields, productId, stockQuantity: 0 } });
      kept.add(created.id);
      // Vendors already selling this product get the new colour at 0 stock.
      const offers = await tx.vendorOffer.findMany({ where: { productId }, select: { id: true } });
      if (offers.length) {
        await tx.vendorOfferColor.createMany({
          data: offers.map((o) => ({ offerId: o.id, colorId: created.id, stockQuantity: 0 })),
          skipDuplicates: true,
        });
      }
    }
  }

  const removed = existing.filter((c) => !kept.has(c.id)).map((c) => c.id);
  if (removed.length) {
    await tx.productColor.deleteMany({ where: { id: { in: removed } } });
    // Offers' totals drop by the removed colours' stock.
    const offers = await tx.vendorOffer.findMany({ where: { productId }, select: { id: true } });
    for (const o of offers) await OfferService.syncOfferStock(tx, o.id);
  }
}

export class ProductController {
  // Load a product's owner and enforce that the current user may manage it.
  // Superadmin bypasses; a vendor may only touch products they own.
  private static async assertCanManageProduct(
    productId: number,
    req: Request,
  ): Promise<void> {
    const jwtPayload = (req as any).jwtPayload as JwtPayload;
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, ownerId: true },
    });
    if (!product) {
      throw new NotFoundError("Product not found");
    }
    assertOwnership(product.ownerId, jwtPayload);
  }

  // Strict brand-ownership check for product create/update.
  //   - superadmin: may use any brand
  //   - vendor: the brand MUST be assigned to them (brand.ownerId === their id).
  //     Unassigned brands and other vendors' brands are rejected — no auto-claim.
  private static async assertBrandAssignable(
    brandId: number | null | undefined,
    jwtPayload: JwtPayload,
    client: any = prisma,
  ): Promise<void> {
    if (jwtPayload.role === ROLES.SUPERADMIN) return; // any brand allowed
    if (!brandId) {
      throw new BadRequestError("A brand assigned to you is required.");
    }
    const brand = await client.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true, name: true },
    });
    if (!brand) {
      throw new BadRequestError("Brand not found");
    }
    if (brand.ownerId !== jwtPayload.userId) {
      throw new ForbiddenError(
        "You can only add products under brands assigned to you.",
      );
    }
  }

  // Create a catalogue product (superadmin). Products carry no price or stock
  // of their own: vendors add those as offers, and the product's price/stock
  // fields are kept as a summary of the offers (OfferService.syncProduct).
  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        name,
        longDescription,
        lowStockThreshold,
        sku,
        brandId,
        categoryId,
        countryOfOrigin,
        isActive,
        isFeatured,
        homepageFeature,
        colors,
        images,
        specifications,
        metaTitle,
        metaDescription,
        faqs,
      }: CreateProductRequest = req.body;
      const faqsValue = faqsForDb(faqs);
      const hasColors = Array.isArray(colors) && colors.length > 0;

      if (!name || !longDescription || !sku || !brandId || !categoryId) {
        throw new BadRequestError("Name, description, SKU, brand, and category are required");
      }
      if (hasColors) {
        for (const c of colors!) {
          if (!c.name || !c.name.trim()) throw new BadRequestError("Each color variant must have a name");
        }
      }

      if (sku) {
        const existingSku = await prisma.product.findUnique({ where: { sku } });
        if (existingSku) throw new ConflictError(`Product with SKU "${sku}" already exists`);
      }

      const baseSlug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");
      const slugTaken = await prisma.product.findUnique({ where: { slug: baseSlug } });
      const slug = slugTaken ? `${baseSlug}-${Date.now()}` : baseSlug;

      const product = await prisma.$transaction(async (tx) => {
        const newProduct = await tx.product.create({
          data: {
            name,
            slug,
            longDescription,
            price: 0,
            stockQuantity: 0,
            lowStockThreshold: lowStockThreshold || 10,
            sku,
            brand: { connect: { id: brandId } },
            category: { connect: { id: categoryId } },
            countryOfOrigin,
            metaTitle,
            metaDescription,
            faqs: faqsValue,
            isActive: isActive ?? true,
            isFeatured: isFeatured ?? false,
            homepageFeature: homepageFeature ?? false,
            colors: hasColors
              ? {
                  create: colors!.map((c, i) => ({
                    name: c.name.trim(),
                    hexCode: c.hexCode?.trim() || null,
                    sku: c.sku?.trim() || null,
                    imageUrl: c.imageUrl?.trim() || null,
                    stockQuantity: 0,
                    displayOrder: c.displayOrder ?? i,
                  })),
                }
              : undefined,
          } as any,
        });

        if (images && images.length > 0) {
          await Promise.all(
            images.map((image) =>
              tx.productImage.create({
                data: {
                  productId: newProduct.id,
                  imageUrl: image.imageUrl,
                  altText: cleanAltText(image.altText) || newProduct.name,
                  isPrimary: image.isPrimary,
                  displayOrder: image.displayOrder,
                },
              }),
            ),
          );
        }

        if (specifications && specifications.length > 0) {
          await Promise.all(
            specifications.map((spec) =>
              tx.productSpecification.create({
                data: { productId: newProduct.id, key: spec.key, value: spec.value },
              }),
            ),
          );
        }

        return newProduct;
      });

      const productWithRelations = await prisma.product.findUnique({
        where: { id: product.id },
        include: {
          brand: true,
          category: true,
          images: { orderBy: { displayOrder: "asc" } },
          specifications: true,
          colors: { orderBy: { displayOrder: "asc" } },
        },
      });

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, parseProductArrays(productWithRelations), "Product created successfully", 201);
    } catch (error) {
      next(error);
    }
  }

  // Bulk create products (Admin). Owner = current user. All-or-nothing: if any
  // item is invalid nothing is created and per-item errors are returned.
  // Images are URL-based here (file uploads aren't supported in bulk).
  static async bulkCreate(req: Request, res: Response, next: NextFunction) {
    try {
      const items: CreateProductRequest[] = req.body.products ?? req.body.items;

      if (!Array.isArray(items) || items.length === 0) {
        throw new BadRequestError("Provide a non-empty 'products' array");
      }
      if (items.length > 50) {
        throw new BadRequestError("Cannot create more than 50 products at once");
      }

      // Pre-fetch referenced brands/categories and existing SKUs/slugs.
      const brandIds = [
        ...new Set(items.map((p) => p?.brandId).filter((v): v is number => !!v)),
      ];
      const categoryIds = [
        ...new Set(
          items.map((p) => p?.categoryId).filter((v): v is number => !!v),
        ),
      ];
      const skus = items
        .map((p) => p?.sku)
        .filter((v): v is string => !!v);

      const [brands, categories, existingSkuRows] = await Promise.all([
        brandIds.length
          ? prisma.brand.findMany({
              where: { id: { in: brandIds } },
              select: { id: true, ownerId: true, name: true },
            })
          : Promise.resolve([]),
        categoryIds.length
          ? prisma.category.findMany({
              where: { id: { in: categoryIds } },
              select: { id: true },
            })
          : Promise.resolve([]),
        skus.length
          ? prisma.product.findMany({
              where: { sku: { in: skus } },
              select: { sku: true },
            })
          : Promise.resolve([]),
      ]);
      const validBrandIds = new Set(brands.map((b) => b.id));
      const brandById = new Map(brands.map((b) => [b.id, b]));
      const validCategoryIds = new Set(categories.map((c) => c.id));
      const existingSkus = new Set(
        existingSkuRows.map((p) => p.sku).filter(Boolean) as string[],
      );

      // Existing slugs (to keep generated slugs unique across DB + batch).
      const existingSlugRows = await prisma.product.findMany({
        select: { slug: true },
      });
      const takenSlugs = new Set(existingSlugRows.map((p) => p.slug));

      const colorError = (
        colors?: typeof items[number]["colors"],
      ): string | null => {
        if (!colors) return null;
        for (const c of colors) {
          if (!c?.name || !String(c.name).trim()) {
            return "each color needs a name";
          }
        }
        return null;
      };

      const errors: { index: number; error: string }[] = [];
      const prepared: any[] = [];
      const seenSkus = new Set<string>();

      items.forEach((p, i) => {
        const hasColors = Array.isArray(p?.colors) && p.colors.length > 0;

        if (
          !p?.name ||
          !p?.longDescription ||
          !p?.sku ||
          !p?.brandId ||
          !p?.categoryId
        ) {
          errors.push({
            index: i,
            error: "name, longDescription, sku, brandId, categoryId are required",
          });
          return;
        }
        if (!validBrandIds.has(p.brandId)) {
          errors.push({ index: i, error: `brand ${p.brandId} not found` });
          return;
        }
        if (!validCategoryIds.has(p.categoryId)) {
          errors.push({ index: i, error: `category ${p.categoryId} not found` });
          return;
        }
        if (existingSkus.has(p.sku)) {
          errors.push({ index: i, error: `SKU "${p.sku}" already exists` });
          return;
        }
        if (seenSkus.has(p.sku)) {
          errors.push({
            index: i,
            error: `duplicate SKU "${p.sku}" within the batch`,
          });
          return;
        }
        const cErr = colorError(p.colors);
        if (cErr) {
          errors.push({ index: i, error: cErr });
          return;
        }

        seenSkus.add(p.sku);

        // Unique slug across DB + this batch (auto-suffix on collision).
        const slug = SlugUtil.makeUniqueSlug(
          SlugUtil.generateSlug(p.name),
          [...takenSlugs],
        );
        takenSlugs.add(slug);

        // Catalogue products start with no price or stock: vendors add offers.
        prepared.push({
          name: p.name,
          slug,
          longDescription: p.longDescription,
          price: 0,
          stockQuantity: 0,
          lowStockThreshold: p.lowStockThreshold || 10,
          sku: p.sku,
          brand: { connect: { id: p.brandId } },
          category: { connect: { id: p.categoryId } },
          countryOfOrigin: p.countryOfOrigin,
          metaTitle: p.metaTitle,
          metaDescription: p.metaDescription,
          isActive: p.isActive ?? true,
          isFeatured: p.isFeatured ?? false,
          homepageFeature: p.homepageFeature ?? false,
          colors: hasColors
            ? {
                create: p.colors!.map((c, idx) => ({
                  name: c.name.trim(),
                  hexCode: c.hexCode?.trim() || null,
                  sku: c.sku?.trim() || null,
                  imageUrl: c.imageUrl?.trim() || null,
                  stockQuantity: 0,
                  displayOrder: c.displayOrder ?? idx,
                })),
              }
            : undefined,
          images:
            p.images && p.images.length > 0
              ? {
                  create: p.images.map((img) => ({
                    imageUrl: img.imageUrl,
                    altText: cleanAltText(img.altText) || p.name,
                    isPrimary: img.isPrimary,
                    displayOrder: img.displayOrder,
                  })),
                }
              : undefined,
          specifications:
            p.specifications && p.specifications.length > 0
              ? {
                  create: p.specifications.map((s) => ({
                    key: s.key,
                    value: s.value,
                  })),
                }
              : undefined,
        });
      });

      if (errors.length > 0) {
        return ResponseUtil.badRequest(
          res,
          `Bulk create failed for ${errors.length} of ${items.length} item(s). No products were created.`,
          errors,
        );
      }

      const created = await prisma.$transaction(
        async (tx) => {
          const out = [];
          for (const data of prepared) {
            const product = await tx.product.create({
              data,
              include: {
                brand: true,
                category: true,
                images: { orderBy: { displayOrder: "asc" } },
                specifications: true,
                colors: { orderBy: { displayOrder: "asc" } },
              },
            });
            out.push(product);
          }
          return out;
        },
        // Creating up to 50 products (with nested colors/images/specs) over a
        // remote pooled connection can exceed the 5s default interactive-tx limit.
        { timeout: 60000, maxWait: 15000 },
      );

      const products = created.map((p) =>
        parseProductArrays(
          ProductController.transformProductResponse(p, true),
        ),
      );

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(
        res,
        { count: products.length, products },
        `${products.length} product(s) created successfully`,
        201,
      );
    } catch (error) {
      next(error);
    }
  }

  // Update product (Admin)
  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const updateData: UpdateProductRequest = req.body;

      const productId = parseId(id);

      // Check if product exists
      const existingProduct = await prisma.product.findUnique({
        where: { id: productId },
        include: {
          images: true,
          specifications: true,
        },
      });

      if (!existingProduct) {
        throw new NotFoundError("Product not found");
      }

      // Extract fields from updateData. Price and stock are not editable here:
      // they are a summary of the vendor offers (OfferService.syncProduct).
      const {
        name,
        longDescription,
        lowStockThreshold,
        sku,
        brandId,
        categoryId,
        countryOfOrigin,
        isActive,
        isFeatured,
        homepageFeature,
        colors,
        images,
        specifications,
        metaTitle,
        metaDescription,
        faqs,
      } = updateData;
      const faqsValue = faqsForDb(faqs); // undefined = unchanged

      // colors provided (even an empty array) => bring the variants in line
      // with the list. Existing colours are matched by id, else by name, and
      // updated in place, so vendors' per-colour stock and cart lines survive.
      const colorsProvided = colors !== undefined;
      if (colorsProvided) {
        for (const c of colors ?? []) {
          if (!c.name || !c.name.trim()) throw new BadRequestError("Each color variant must have a name");
        }
      }

      // Check if SKU is being changed and if it's already in use
      if (sku && sku !== existingProduct.sku) {
        const existingSku = await prisma.product.findUnique({
          where: { sku },
        });

        if (existingSku) {
          throw new ConflictError(`Product with SKU "${sku}" already exists`);
        }
      }

      // Generate new slug if name is being changed
      let slug = existingProduct.slug;
      if (name && name !== existingProduct.name) {
        slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "");

        // Check if new slug already exists
        const existingSlug = await prisma.product.findFirst({
          where: {
            slug,
            id: { not: productId },
          },
        });

        if (existingSlug) {
          slug = `${slug}-${Date.now()}`;
        }
      }

      // Update product with images and specifications in a transaction
      const product = await prisma.$transaction(async (tx) => {
        // 1. Update product
        const updatedProduct = await tx.product.update({
          where: { id: productId },
          data: {
            name,
            slug,
            longDescription,
            lowStockThreshold,
            sku,
            brand: brandId !== undefined
              ? (brandId ? { connect: { id: brandId } } : { disconnect: true })
              : undefined,
            category: categoryId !== undefined
              ? (categoryId ? { connect: { id: categoryId } } : { disconnect: true })
              : undefined,
            countryOfOrigin,
            isActive,
            isFeatured,
            homepageFeature,
            metaTitle,
            metaDescription,
            faqs: faqsValue,
          } as any,
        });

        // 2. Update images if provided
        if (images !== undefined) {
          await tx.productImage.deleteMany({ where: { productId } });

          if (images && images.length > 0) {
            await Promise.all(
              images.map((image) =>
                tx.productImage.create({
                  data: {
                    productId,
                    imageUrl: image.imageUrl,
                    altText: cleanAltText(image.altText) || updatedProduct.name,
                    isPrimary: image.isPrimary,
                    displayOrder: image.displayOrder,
                  },
                }),
              ),
            );
          }
        }

        // 3. Update specifications if provided
        if (specifications !== undefined) {
          await tx.productSpecification.deleteMany({ where: { productId } });

          if (specifications && specifications.length > 0) {
            await Promise.all(
              specifications.map((spec) =>
                tx.productSpecification.create({
                  data: { productId, key: spec.key, value: spec.value },
                }),
              ),
            );
          }
        }

        // 4. Bring colour variants in line with the list (empty array clears
        //    them). Kept colours keep their id, and with it vendor stock.
        if (colorsProvided) {
          await syncProductColors(tx, productId, colors ?? []);
          await OfferService.syncProduct(tx, productId);
        }

        return updatedProduct;
      });

      // Delete orphaned Supabase Storage files for images that were removed
      if (images !== undefined) {
        const newUrls = new Set((images || []).map((img) => img.imageUrl));
        const toDelete = existingProduct.images
          .filter((img) => !newUrls.has(img.imageUrl))
          .map((img) => img.imageUrl);

        if (toDelete.length > 0) {
          void StorageService.deleteImages(toDelete).catch((err) =>
            console.error("Failed to delete old product images from storage:", err),
          );
        }
      }

      // Fetch updated product with parallel queries (same pattern as getBySlug)
      const [updatedProduct, allCategories, updatedImages, updatedSpecs, updatedColors] =
        await Promise.all([
          prisma.product.findUnique({ where: { id: product.id }, include: { brand: true } }),
          prisma.category.findMany({
            select: { id: true, name: true, slug: true, parentId: true, level: true, description: true, isActive: true },
          }),
          prisma.productImage.findMany({
            where: { productId: product.id },
            orderBy: { displayOrder: "asc" },
          }),
          prisma.productSpecification.findMany({
            where: { productId: product.id },
          }),
          prisma.productColor.findMany({
            where: { productId: product.id },
            orderBy: { displayOrder: "asc" },
          }),
        ]);

      const catMap = new Map(allCategories.map((c) => [c.id, c]));
      const category = ProductController.buildCategoryWithParents(
        updatedProduct!.categoryId,
        catMap,
      );
      const fullProduct = { ...updatedProduct, category, images: updatedImages, specifications: updatedSpecs, colors: updatedColors };
      const response = ProductController.transformProductResponse(fullProduct, true);

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(res, response, "Product updated successfully");
    } catch (error) {
      next(error);
    }
  }

  // Helper function to get all category IDs including children
  private static async getCategoryIdsWithChildren(
    categoryId: number,
  ): Promise<number[]> {
    const category = await prisma.category.findUnique({
      where: { id: categoryId },
    });

    if (!category) return [];

    const categoryIds: number[] = [categoryId];

    if (category.level === 1) {
      // Get all level 2 children
      const level2Categories = await prisma.category.findMany({
        where: { parentId: categoryId, level: 2 },
        select: { id: true },
      });

      const level2Ids = level2Categories.map((cat) => cat.id);
      categoryIds.push(...level2Ids);

      // Get all level 3 children
      if (level2Ids.length > 0) {
        const level3Categories = await prisma.category.findMany({
          where: { parentId: { in: level2Ids }, level: 3 },
          select: { id: true },
        });

        categoryIds.push(...level3Categories.map((cat) => cat.id));
      }
    } else if (category.level === 2) {
      // Get all level 3 children
      const level3Categories = await prisma.category.findMany({
        where: { parentId: categoryId, level: 3 },
        select: { id: true },
      });

      categoryIds.push(...level3Categories.map((cat) => cat.id));
    }

    return categoryIds;
  }

  // Get all products with filters (Public)
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        page = 1,
        limit = 12,
        search,
        categoryId,
        categorySlug,
        brandId,
        brandSlug,
        minPrice,
        maxPrice,
        inStock,
        isFeatured,
        sortBy = "createdAt",
        sortOrder = "desc",
      } = req.query;

      const cacheKey = `products:list:${JSON.stringify(req.query)}`;
      const cached = await CacheService.get(cacheKey);
      if (cached) return ResponseUtil.success(res, cached, "Products retrieved successfully");

      const { pageNum, limitNum, skip } = parsePagination(page, limit);

      // Build where clause. Public storefront only ever shows active products
      // (deactivated products — e.g. from a deactivated vendor — stay hidden).
      const where: any = {
        isActive: true,
        // Marketplace: only products at least one active vendor sells.
        offers: { some: SELLABLE_OFFER },
      };

      if (search) {
        where.OR = [
          { name: { contains: search as string, mode: "insensitive" } },
          { longDescription: { contains: search as string, mode: "insensitive" } },
        ];
      }

      if (categoryId || categorySlug) {
        let targetCategoryId: number | null = null;

        if (categorySlug) {
          const category = await prisma.category.findUnique({
            where: { slug: categorySlug as string },
          });
          targetCategoryId = category?.id || null;
        } else {
          targetCategoryId = parseId(categoryId, "categoryId");
        }

        if (targetCategoryId) {
          const categoryIds =
            await ProductController.getCategoryIdsWithChildren(
              targetCategoryId,
            );

          if (categoryIds.length > 0) {
            where.categoryId =
              categoryIds.length === 1 ? categoryIds[0] : { in: categoryIds };
          }
        }
      }

      // Handle brand filtering (by ID or slug)
      if (brandId || brandSlug) {
        if (brandSlug) {
          const brand = await prisma.brand.findUnique({
            where: { slug: brandSlug as string },
            select: { id: true },
          });
          if (brand) {
            where.brandId = brand.id;
          }
        } else {
          where.brandId = parseId(brandId, "brandId");
        }
      }

      if (minPrice || maxPrice) {
        where.price = {};
        if (minPrice) where.price.gte = parseFloat(minPrice as string);
        if (maxPrice) where.price.lte = parseFloat(maxPrice as string);
      }

      if (inStock === "true") {
        where.stockQuantity = { gt: 0 };
      }

      if (isFeatured === "true") {
        where.isFeatured = true;
      }

      if (req.query.homepageFeature === "true") {
        where.homepageFeature = true;
      }

      // Build orderBy
      const orderBy: any = {};
      orderBy[sortBy as string] = sortOrder;

      // Get products with pagination
      const [products, total] = await Promise.all([
        prisma.product.findMany({
          where,
          include: {
            brand: true,
            category: true,
            // Primary image first, plus the next one: product cards show
            // the second picture on hover.
            images: {
              orderBy: [{ isPrimary: "desc" }, { displayOrder: "asc" }],
              take: 2,
            },
            colors: { orderBy: { displayOrder: "asc" } },
            _count: { select: { offers: { where: SELLABLE_OFFER } } },
            offers: CHEAPEST_OFFER,
          },
          skip,
          take: limitNum,
          orderBy,
        }),
        prisma.product.count({ where }),
      ]);

      // Transform products
      const transformedProducts = products.map(
        (product) => ProductController.transformProductResponse(withCheapestOffer(product), false), // false = don't include costPrice
      );

      // Parse JSON arrays for each product
      const parsedProducts = transformedProducts.map(parseProductArrays);

      const result = {
        data: parsedProducts,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
      };
      CacheService.setBackground(cacheKey, result, TTL.PRODUCT_LIST);
      return ResponseUtil.success(res, result, "Products retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // The catalogue for the admin panel. The superadmin manages it; vendors
  // browse it to add their offers (each row says whether they already sell
  // it). ?vendorId= (superadmin) narrows to products that vendor sells. Never cached.
  static async getAdminProducts(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const jwtPayload = (req as any).jwtPayload as JwtPayload;
      const {
        page = 1,
        limit = 20,
        search,
        isActive,
        vendorId,
        sortBy = "createdAt",
        sortOrder = "desc",
      } = req.query;

      const { pageNum, limitNum, skip } = parsePagination(page, limit);

      const where: any = {};

      const isSuperAdmin = jwtPayload.role === ROLES.SUPERADMIN;
      if (isSuperAdmin && vendorId) {
        where.offers = { some: { vendorId: parseId(vendorId, "vendorId") } };
      }
      // ?boosted=true: products with an offer sponsored right now.
      if (req.query.boosted === "true") {
        where.AND = [...(where.AND ?? []), { offers: { some: { isActive: true, sponsoredUntil: { gt: new Date() } } } }];
      }
      // Vendors only see the live catalogue.
      if (!isSuperAdmin) where.isActive = true;

      if (search) {
        where.OR = [
          { name: { contains: search as string, mode: "insensitive" } },
          { sku: { contains: search as string, mode: "insensitive" } },
        ];
      }

      if (isActive !== undefined) {
        where.isActive = isActive === "true";
      }

      if (req.query.isFeatured !== undefined) {
        where.isFeatured = req.query.isFeatured === "true";
      }

      if (req.query.homepageFeature !== undefined) {
        where.homepageFeature = req.query.homepageFeature === "true";
      }

      const orderBy: any = {};
      orderBy[sortBy as string] = sortOrder;

      const [products, total] = await Promise.all([
        prisma.product.findMany({
          where,
          include: {
            brand: true,
            category: true,
            images: { where: { isPrimary: true }, take: 1 },
            colors: { orderBy: { displayOrder: "asc" } },
            _count: { select: { offers: { where: SELLABLE_OFFER } } },
            // The caller's own offer, if any (vendors: "Edit my offer" vs "Sell this").
            offers: {
              where: { vendorId: jwtPayload.userId },
              select: { id: true, price: true, stockQuantity: true, isActive: true },
              take: 1,
            },
          },
          skip,
          take: limitNum,
          orderBy,
        }),
        prisma.product.count({ where }),
      ]);

      // Who is boosting each listed product right now (and until when).
      const boosts = products.length
        ? await prisma.vendorOffer.findMany({
            where: { productId: { in: products.map((p) => p.id) }, isActive: true, sponsoredUntil: { gt: new Date() } },
            select: { productId: true, sponsoredUntil: true, vendor: { select: { id: true, companyName: true } } },
            orderBy: { sponsoredUntil: "asc" },
          })
        : [];

      const data = products.map(({ offers, ...product }) => ({
        ...parseProductArrays(ProductController.transformProductResponse(product, true)),
        myOffer: offers[0] ?? null,
        boostedBy: boosts
          .filter((b) => b.productId === product.id)
          .map((b) => ({ vendorId: b.vendor.id, vendorName: b.vendor.companyName, until: b.sponsoredUntil })),
      }));

      return ResponseUtil.success(
        res,
        {
          data,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
          },
        },
        "Products retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Get products with discounts (originalPrice > price)
  static getDiscountedProducts = async (req: Request, res: Response) => {
    try {
      const limit = parseLimit(req.query.limit, 10);

      const cacheKey = `products:discounted:${limit}`;
      const cached = await CacheService.get(cacheKey);
      if (cached) {
        return res.status(200).json({ status: "success", data: { data: cached } });
      }

      const products = await prisma.product.findMany({
        where: {
          isActive: true,
          offers: { some: SELLABLE_OFFER },
          AND: [
            { originalPrice: { not: null } },
            {
              originalPrice: {
                gt: prisma.product.fields.price,
              },
            },
          ],
        },
        include: {
          brand: true,
          category: true,
          colors: { orderBy: { displayOrder: "asc" } },
          images: {
            orderBy: {
              displayOrder: "asc",
            },
          },
          _count: { select: { offers: { where: SELLABLE_OFFER } } },
          offers: CHEAPEST_OFFER,
        },
        take: limit,
        orderBy: {
          createdAt: "desc",
        },
      });

      // Transform products
      const transformedProducts = products.map(
        (product) => ProductController.transformProductResponse(withCheapestOffer(product), false), // false = don't include costPrice
      );

      CacheService.setBackground(cacheKey, transformedProducts, TTL.PRODUCT_LIST);
      res.status(200).json({
        status: "success",
        data: { data: transformedProducts },
        pagination: {
          total: transformedProducts.length,
          page: 1,
          limit,
        },
      });
    } catch (error) {
      console.error("Get discounted products error:", error);
      res.status(500).json({
        status: "error",
        message: "Failed to fetch discounted products",
      });
    }
  };

  // Compare up to 3 products side by side (Public).
  // Usage: GET /products/compare?ids=1,2,3
  // Returns the products (active only, in the requested order) plus a unified,
  // ordered list of spec keys so the client can align rows across products.
  static async compare(req: Request, res: Response, next: NextFunction) {
    try {
      const raw = req.query.ids;
      const ids = (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [])
        .map((v) => parseInt(String(v).trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);

      const uniqueIds = [...new Set(ids)];

      if (uniqueIds.length < 2) {
        throw new BadRequestError(
          "Provide at least 2 product ids to compare (e.g. ?ids=1,2).",
        );
      }
      if (uniqueIds.length > 3) {
        throw new BadRequestError(
          "You can compare a maximum of 3 products at a time.",
        );
      }

      const products = await prisma.product.findMany({
        where: { id: { in: uniqueIds }, isActive: true },
        include: {
          brand: true,
          category: true,
          specifications: true,
          colors: { orderBy: { displayOrder: "asc" } },
          images: { where: { isPrimary: true }, take: 1 },
          _count: { select: { offers: { where: SELLABLE_OFFER } } },
          offers: CHEAPEST_OFFER,
        },
      });

      // Preserve the caller's order and drop any missing/inactive ids.
      const byId = new Map(products.map((p) => [p.id, p]));
      const ordered = uniqueIds
        .map((id) => byId.get(id))
        .filter((p): p is (typeof products)[number] => Boolean(p));

      if (ordered.length === 0) {
        throw new NotFoundError("No matching products found to compare.");
      }

      // Approved-review rating per product (same basis as the product page).
      const ratings = await prisma.review.groupBy({
        by: ["productId"],
        where: { productId: { in: ordered.map((p) => p.id) }, isApproved: true },
        _avg: { rating: true },
        _count: { _all: true },
      });
      const ratingById = new Map(ratings.map((r) => [r.productId, r]));

      const transformed = ordered.map((p) => {
        const r = ratingById.get(p.id);
        return {
          ...ProductController.transformProductResponse(withCheapestOffer(p), false),
          averageRating: r?._avg.rating ? Math.round(r._avg.rating * 10) / 10 : 0,
          reviewCount: r?._count._all ?? 0,
        };
      });

      // Union of spec keys in first-seen order — lets the UI render aligned rows.
      const specKeys: string[] = [];
      for (const p of transformed) {
        for (const s of p.specifications ?? []) {
          if (!specKeys.includes(s.key)) specKeys.push(s.key);
        }
      }

      return ResponseUtil.success(
        res,
        { products: transformed, specKeys },
        "Products retrieved for comparison",
      );
    } catch (error) {
      next(error);
    }
  }

  // Resolve a category with its parent chain using a pre-fetched category map
  private static buildCategoryWithParents(
    categoryId: number | null,
    catMap: Map<number, any>,
  ): any {
    if (!categoryId) return null;
    const cat = catMap.get(categoryId);
    if (!cat) return null;
    return {
      ...cat,
      parent: cat.parentId ? ProductController.buildCategoryWithParents(cat.parentId, catMap) : null,
    };
  }

  // Get single product by slug (Public)
  static async getBySlug(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;

      const cacheKey = `products:slug:${slug}`;
      const cached = await CacheService.get<any>(cacheKey);
      if (cached) {
        const offers = await OfferService.rankedOffers(prisma, cached.id);
        return ResponseUtil.success(res, { ...cached, offers }, "Product retrieved successfully");
      }

      // Run all 4 queries in parallel — cuts 6 sequential RTTs down to 1 parallel group
      const [product, allCategories, images, specifications, colors] = await Promise.all([
        prisma.product.findUnique({ where: { slug }, include: { brand: true } }),
        prisma.category.findMany({
          select: { id: true, name: true, slug: true, parentId: true, level: true, description: true, isActive: true },
        }),
        prisma.productImage.findMany({
          where: { product: { slug } },
          orderBy: { displayOrder: "asc" },
        }),
        prisma.productSpecification.findMany({
          where: { product: { slug } },
        }),
        prisma.productColor.findMany({
          where: { product: { slug } },
          orderBy: { displayOrder: "asc" },
        }),
      ]);

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      if (!product.isActive) {
        throw new NotFoundError("Product not available");
      }

      const catMap = new Map(allCategories.map((c) => [c.id, c]));
      const category = ProductController.buildCategoryWithParents(product.categoryId, catMap);

      const fullProduct = { ...product, category, images, specifications, colors };
      const response = ProductController.transformProductResponse(fullProduct, false);

      CacheService.setBackground(cacheKey, response, TTL.PRODUCT_SLUG);
      const offers = await OfferService.rankedOffers(prisma, product.id);
      return ResponseUtil.success(res, { ...response, offers }, "Product retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Get single product by ID (Admin)
  static async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const productId = parseId(id);

      // Run all queries in parallel
      const [product, allCategories, images, specifications, colors] = await Promise.all([
        prisma.product.findUnique({ where: { id: productId }, include: { brand: true } }),
        prisma.category.findMany({
          select: { id: true, name: true, slug: true, parentId: true, level: true, description: true, isActive: true },
        }),
        prisma.productImage.findMany({
          where: { productId },
          orderBy: { displayOrder: "asc" },
        }),
        prisma.productSpecification.findMany({
          where: { productId },
        }),
        prisma.productColor.findMany({
          where: { productId },
          orderBy: { displayOrder: "asc" },
        }),
      ]);

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      const catMap = new Map(allCategories.map((c) => [c.id, c]));
      const category = ProductController.buildCategoryWithParents(product.categoryId, catMap);

      const fullProduct = { ...product, category, images, specifications, colors };
      const response = ProductController.transformProductResponse(fullProduct, true);

      return ResponseUtil.success(
        res,
        parseProductArrays(response),
        "Product retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // // Update product (Admin only)
  // static async update(req: Request, res: Response, next: NextFunction) {
  //   try {
  //     const { id } = req.params;
  //     const updateData: UpdateProductRequest = req.body;

  //     // Check if product exists
  //     const existingProduct = await prisma.product.findUnique({
  //       where: { id: parseId(id) },
  //     });

  //     if (!existingProduct) {
  //       throw new NotFoundError("Product not found");
  //     }

  //     // If updating slug, check for conflicts
  //     if (updateData.slug && updateData.slug !== existingProduct.slug) {
  //       const slugExists = await prisma.product.findUnique({
  //         where: { slug: updateData.slug },
  //       });

  //       if (slugExists) {
  //         throw new ConflictError("Slug already exists");
  //       }
  //     }

  //     // If updating SKU, check for conflicts
  //     if (updateData.sku && updateData.sku !== existingProduct.sku) {
  //       const skuExists = await prisma.product.findUnique({
  //         where: { sku: updateData.sku },
  //       });

  //       if (skuExists) {
  //         throw new ConflictError("SKU already exists");
  //       }
  //     }

  //     // Validate brand if provided
  //     if (updateData.brandId) {
  //       const brand = await prisma.brand.findUnique({
  //         where: { id: updateData.brandId },
  //       });
  //       if (!brand) {
  //         throw new NotFoundError("Brand not found");
  //       }
  //     }

  //     // Validate category if provided
  //     if (updateData.categoryId) {
  //       const category = await prisma.category.findUnique({
  //         where: { id: updateData.categoryId },
  //       });
  //       if (!category) {
  //         throw new NotFoundError("Category not found");
  //       }
  //     }

  //     // Convert arrays to JSON strings if provided
  //     const dataToUpdate: any = { ...updateData };

  //     if (updateData.effectiveFor !== undefined) {
  //       dataToUpdate.effectiveFor = JsonUtil.arrayToJson(
  //         updateData.effectiveFor
  //       );
  //     }
  //     if (updateData.features !== undefined) {
  //       dataToUpdate.features = JsonUtil.arrayToJson(updateData.features);
  //     }
  //     if (updateData.certifications !== undefined) {
  //       dataToUpdate.certifications = JsonUtil.arrayToJson(
  //         updateData.certifications
  //       );
  //     }
  //     if (updateData.badges !== undefined) {
  //       dataToUpdate.badges = JsonUtil.arrayToJson(updateData.badges);
  //     }

  //     // Update product
  //     const product = await prisma.product.update({
  //       where: { id: parseId(id) },
  //       data: dataToUpdate,
  //       include: {
  //         brand: true,
  //         category: {
  //           include: {
  //             parent: {
  //               include: {
  //                 parent: true,
  //               },
  //             },
  //           },
  //         },
  //         images: {
  //           orderBy: { displayOrder: "asc" },
  //         },
  //         specifications: true,
  //       },
  //     });

  //     // Transform response
  //     const response = ProductController.transformProductResponse(
  //       product,
  //       true
  //     );

  //     return ResponseUtil.success(
  //       res,
  //       response,
  //       "Product updated successfully"
  //     );
  //   } catch (error) {
  //     next(error);
  //   }
  // }

  // Delete product (Admin only)
  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const productId = parseId(id);

      // Fetch product with images (for storage cleanup) and its order-item count
      const product = await prisma.product.findUnique({
        where: { id: productId },
        include: {
          images: true,
          _count: { select: { orderItems: true } },
        },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      // Vendors may only delete their own products (superadmin bypasses)
      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // A product referenced by past orders can't be hard-deleted without losing
      // order history. Archive it instead (deactivate + hide from the store).
      if (product._count.orderItems > 0) {
        await prisma.product.update({
          where: { id: productId },
          data: { isActive: false },
        });

        await CacheService.invalidatePattern("products:*");
        return ResponseUtil.success(
          res,
          { archived: true },
          "Product has existing orders, so it was archived (deactivated) instead of deleted to preserve order history.",
        );
      }

      // No orders reference it — safe to hard-delete. Remove storage images first.
      if (product.images.length > 0) {
        await StorageService.deleteImages(
          product.images.map((img) => img.imageUrl),
        );
      }

      // Delete product — cascade removes images, colors, cart/wishlist rows
      await prisma.product.delete({ where: { id: productId } });

      await CacheService.invalidatePattern("products:*");
      return ResponseUtil.success(
        res,
        { archived: false },
        "Product deleted successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Helper method to transform product response
  private static transformProductResponse(
    product: any,
    includeCostPrice: boolean = false,
  ) {
    // Convert JSON string back to array
    const badges = JsonUtil.jsonToArray(product.badges);

    // Calculate stock status (product.stockQuantity is kept in sync as the
    // aggregate of any color-variant stock, so this stays correct either way).
    let stockStatus: "in_stock" | "low_stock" | "out_of_stock" = "in_stock";
    if (product.stockQuantity === 0) {
      stockStatus = "out_of_stock";
    } else if (product.stockQuantity <= product.lowStockThreshold) {
      stockStatus = "low_stock";
    }

    // Calculate discount percentage if originalPrice exists
    let discountPercentage: number | undefined;
    if (product.originalPrice && product.originalPrice > product.price) {
      discountPercentage = Math.round(
        ((product.originalPrice - product.price) / product.originalPrice) * 100,
      );
    }

    const response: any = {
      ...product,
      badges,
      stockStatus,
      discountPercentage,
    };
    // Number of vendors selling it (when the query counted them).
    if (product._count?.offers !== undefined) {
      response.offerCount = product._count.offers;
      delete response._count;
    }

    // Hide costPrice from public
    if (!includeCostPrice) {
      delete response.costPrice;
    }

    return response;
  }

  // ==================== PRODUCT IMAGES ====================

  // Add images to product (Admin only)
  static async addImages(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { images }: { images: ProductImageRequest[] } = req.body;

      // Validation
      if (!images || !Array.isArray(images) || images.length === 0) {
        throw new BadRequestError("Images array is required");
      }

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: parseId(id) },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // Validate image data
      for (const image of images) {
        if (!image.imageUrl) {
          throw new BadRequestError("Image URL is required for all images");
        }
      }

      // If any image is marked as primary, unset existing primary
      const hasPrimary = images.some((img) => img.isPrimary === true);
      if (hasPrimary) {
        await prisma.productImage.updateMany({
          where: { productId: parseId(id) },
          data: { isPrimary: false },
        });
      }

      // Create images
      const createdImages = await Promise.all(
        images.map((image, index) =>
          prisma.productImage.create({
            data: {
              productId: parseId(id),
              imageUrl: image.imageUrl,
              altText: image.altText,
              isPrimary: image.isPrimary || false,
              displayOrder: image.displayOrder ?? index + 1,
            },
          }),
        ),
      );

      return ResponseUtil.success(
        res,
        createdImages,
        "Images added successfully",
        201,
      );
    } catch (error) {
      next(error);
    }
  }

  // Get product images (Public)
  static async getImages(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: parseId(id) },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      const images = await prisma.productImage.findMany({
        where: { productId: parseId(id) },
        orderBy: { displayOrder: "asc" },
      });

      return ResponseUtil.success(res, images, "Images retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Update single image (Admin only)
  static async updateImage(req: Request, res: Response, next: NextFunction) {
    try {
      const { id, imageId } = req.params;
      const { imageUrl, altText, isPrimary, displayOrder } = req.body;

      // Parse IDs to integers
      const productId = parseId(id);
      const imageIdInt = parseId(imageId, "image ID");

      // Check if image exists
      const existingImage = await prisma.productImage.findUnique({
        where: { id: imageIdInt }, // ✅ Fixed: use parsed integer
      });

      if (!existingImage || existingImage.productId !== productId) {
        throw new NotFoundError("Image not found");
      }

      await ProductController.assertCanManageProduct(productId, req);

      // If setting as primary, unset other primary images
      if (isPrimary === true) {
        await prisma.productImage.updateMany({
          where: {
            productId: productId,
            id: { not: imageIdInt }, // ✅ Fixed: use parsed integer
          },
          data: { isPrimary: false },
        });
      }

      // Update image
      const image = await prisma.productImage.update({
        where: { id: imageIdInt }, // ✅ Fixed: use parsed integer
        data: {
          imageUrl,
          altText,
          isPrimary,
          displayOrder,
        },
      });

      return ResponseUtil.success(res, image, "Image updated successfully");
    } catch (error) {
      next(error);
    }
  }

  // Delete single image (Admin only)
  static async deleteImage(req: Request, res: Response, next: NextFunction) {
    try {
      const { id, imageId } = req.params;

      const productId = parseId(id);
      const imageIdInt = parseId(imageId, "image ID");

      const image = await prisma.productImage.findUnique({
        where: { id: imageIdInt },
      });

      if (!image || image.productId !== productId) {
        throw new NotFoundError("Image not found");
      }

      await ProductController.assertCanManageProduct(productId, req);

      // Delete from Supabase Storage, then remove DB record
      await StorageService.deleteImage(image.imageUrl);
      await prisma.productImage.delete({ where: { id: imageIdInt } });

      return ResponseUtil.success(res, null, "Image deleted successfully");
    } catch (error) {
      next(error);
    }
  }

  // Set primary image (Admin only)
  static async setPrimaryImage(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id, imageId } = req.params;

      // Parse IDs to integers
      const productId = parseId(id);
      const imageIdInt = parseId(imageId, "image ID");

      // Check if image exists and belongs to product
      const image = await prisma.productImage.findUnique({
        where: { id: imageIdInt }, // ✅ Fixed: use parsed integer
      });

      if (!image || image.productId !== productId) {
        throw new NotFoundError("Image not found");
      }

      await ProductController.assertCanManageProduct(productId, req);

      // Unset all primary images for this product
      await prisma.productImage.updateMany({
        where: { productId: productId },
        data: { isPrimary: false },
      });

      // Set this image as primary
      const updatedImage = await prisma.productImage.update({
        where: { id: imageIdInt }, // ✅ Fixed: use parsed integer
        data: { isPrimary: true },
      });

      return ResponseUtil.success(
        res,
        updatedImage,
        "Primary image updated successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Upload image file to Supabase Storage and attach to product (Admin only)
  static async uploadImage(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const productId = parseId(id);
      const file = req.file;

      if (!file) {
        throw new BadRequestError("Image file is required");
      }

      const product = await prisma.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // Upload to Supabase Storage
      const imageUrl = await StorageService.uploadImage(file, "products");

      // Check if this product has any images yet (first image becomes primary)
      const existingCount = await prisma.productImage.count({
        where: { productId },
      });

      const image = await prisma.productImage.create({
        data: {
          productId,
          imageUrl,
          altText: product.name,
          isPrimary: existingCount === 0,
          displayOrder: existingCount,
        },
      });

      return ResponseUtil.success(res, image, "Image uploaded successfully", 201);
    } catch (error) {
      next(error);
    }
  }

  // Reorder images (Admin only)
  static async reorderImages(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const {
        imageOrders,
      }: { imageOrders: { imageId: number; displayOrder: number }[] } =
        req.body;

      // Parse product ID
      const productId = parseId(id);

      if (!imageOrders || !Array.isArray(imageOrders)) {
        throw new BadRequestError("imageOrders array is required");
      }

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // Update all image orders
      await Promise.all(
        imageOrders.map(({ imageId, displayOrder }) =>
          prisma.productImage.updateMany({
            where: {
              id: parseId(imageId, "image ID"), // ✅ Fixed: ensure integer
              productId: productId,
            },
            data: { displayOrder: parseIntParam(displayOrder, "display order") }, // ✅ Fixed: ensure integer
          }),
        ),
      );

      // Get updated images
      const images = await prisma.productImage.findMany({
        where: { productId: productId },
        orderBy: { displayOrder: "asc" },
      });

      return ResponseUtil.success(res, images, "Images reordered successfully");
    } catch (error) {
      next(error);
    }
  }

  // ==================== PRODUCT SPECIFICATIONS ====================

  // Add specifications to product (Admin only)
  static async addSpecifications(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const {
        specifications,
      }: { specifications: ProductSpecificationRequest[] } = req.body;

      // Parse product ID
      const productId = parseId(id);

      // Validation
      if (
        !specifications ||
        !Array.isArray(specifications) ||
        specifications.length === 0
      ) {
        throw new BadRequestError("Specifications array is required");
      }

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // Validate specification data
      for (const spec of specifications) {
        if (!spec.key || !spec.value) {
          throw new BadRequestError(
            "Key and value are required for all specifications",
          );
        }
      }

      // Create specifications
      const createdSpecs = await Promise.all(
        specifications.map((spec) =>
          prisma.productSpecification.create({
            data: {
              productId: productId,
              key: spec.key,
              value: spec.value,
            },
          }),
        ),
      );

      return ResponseUtil.success(
        res,
        createdSpecs,
        "Specifications added successfully",
        201,
      );
    } catch (error) {
      next(error);
    }
  }

  // Get product specifications (Public)
  static async getSpecifications(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const productId = parseId(id);

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      const specifications = await prisma.productSpecification.findMany({
        where: { productId: productId },
      });

      return ResponseUtil.success(
        res,
        specifications,
        "Specifications retrieved successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Update single specification (Admin only)
  static async updateSpecification(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id, specId } = req.params;
      const { key, value } = req.body;

      // Parse IDs
      const productId = parseId(id);
      const specIdInt = parseId(specId, "spec ID");

      // Check if specification exists
      const existingSpec = await prisma.productSpecification.findUnique({
        where: { id: specIdInt },
      });

      if (!existingSpec || existingSpec.productId !== productId) {
        throw new NotFoundError("Specification not found");
      }

      await ProductController.assertCanManageProduct(productId, req);

      // Update specification
      const specification = await prisma.productSpecification.update({
        where: { id: specIdInt },
        data: {
          key,
          value,
        },
      });

      return ResponseUtil.success(
        res,
        specification,
        "Specification updated successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Delete single specification (Admin only)
  static async deleteSpecification(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id, specId } = req.params;

      // Parse IDs
      const productId = parseId(id);
      const specIdInt = parseId(specId, "spec ID");

      // Check if specification exists
      const specification = await prisma.productSpecification.findUnique({
        where: { id: specIdInt },
      });

      if (!specification || specification.productId !== productId) {
        throw new NotFoundError("Specification not found");
      }

      await ProductController.assertCanManageProduct(productId, req);

      // Delete specification
      await prisma.productSpecification.delete({
        where: { id: specIdInt },
      });

      return ResponseUtil.success(
        res,
        null,
        "Specification deleted successfully",
      );
    } catch (error) {
      next(error);
    }
  }

  // Bulk update specifications (Admin only)
  static async bulkUpdateSpecifications(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const {
        specifications,
      }: { specifications: ProductSpecificationRequest[] } = req.body;

      // Parse product ID
      const productId = parseId(id);

      if (!specifications || !Array.isArray(specifications)) {
        throw new BadRequestError("Specifications array is required");
      }

      // Check if product exists
      const product = await prisma.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError("Product not found");
      }

      assertOwnership(product.ownerId, (req as any).jwtPayload as JwtPayload);

      // Delete all existing specifications
      await prisma.productSpecification.deleteMany({
        where: { productId: productId },
      });

      // Create new specifications
      const createdSpecs = await Promise.all(
        specifications.map((spec) =>
          prisma.productSpecification.create({
            data: {
              productId: productId,
              key: spec.key,
              value: spec.value,
            },
          }),
        ),
      );

      return ResponseUtil.success(
        res,
        createdSpecs,
        "Specifications updated successfully",
      );
    } catch (error) {
      next(error);
    }
  }
}

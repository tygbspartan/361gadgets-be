import { Request, Response, NextFunction } from "express";
import prisma from "../config/database.config";
import { ResponseUtil } from "../utils/response.util";
import { parseId } from "../utils/parseId.util";
import { SlugUtil } from "../utils/slug.util";
import { BadRequestError, NotFoundError, ConflictError } from "../utils/customError.util";
import { StorageService } from "../services/storage.service";
import { CacheService, TTL } from "../services/cache.service";
import { faqsForDb, optionalTextForDb } from "../utils/faqs.util";

/*
 * Buying guides (/guides). Public routes see published guides only; the
 * superadmin writes, publishes and deletes them.
 */

// What the /guides list and sitemap need: everything but the body and FAQs.
const LIST_SELECT = {
  id: true,
  title: true,
  slug: true,
  excerpt: true,
  coverImageUrl: true,
  authorName: true,
  publishedAt: true,
  updatedAt: true,
} as const;

const MAX_BODY = 100_000;

function requiredText(input: unknown, label: string, max: number): string {
  if (typeof input !== "string" || !input.trim()) throw new BadRequestError(`${label} is required`);
  const value = input.trim();
  if (value.length > max) throw new BadRequestError(`${label} must be at most ${max} characters`);
  return value;
}

/** Body fields shared by create and update. undefined = leave as is. */
function guideFields(body: Record<string, unknown>, creating: boolean) {
  return {
    title:
      body.title !== undefined || creating ? requiredText(body.title, "Title", 200) : undefined,
    body:
      body.body !== undefined || creating ? requiredText(body.body, "Guide text", MAX_BODY) : undefined,
    excerpt: optionalTextForDb(body.excerpt, "Summary", 500),
    metaTitle: optionalTextForDb(body.metaTitle, "Meta title", 120),
    metaDescription: optionalTextForDb(body.metaDescription, "Meta description", 300),
    authorName: optionalTextForDb(body.authorName, "Author", 100),
    faqs: faqsForDb(body.faqs),
  };
}

/** Normalises a typed slug (or the title) and checks no other guide has it. */
async function uniqueSlug(raw: string, exceptId?: number): Promise<string> {
  const slug = SlugUtil.generateSlug(raw);
  if (!slug) throw new BadRequestError("Slug cannot be empty");
  const taken = await prisma.guide.findUnique({ where: { slug }, select: { id: true } });
  if (taken && taken.id !== exceptId) throw new ConflictError(`A guide with the slug "${slug}" already exists`);
  return slug;
}

async function guideChanged() {
  // "guides:" keys are also the storefront's cue to refresh its pages.
  await CacheService.invalidatePattern("guides:*");
}

export class GuideController {
  // Public: published guides, newest first.
  static async getPublished(_req: Request, res: Response, next: NextFunction) {
    try {
      const cacheKey = "guides:list";
      const cached = await CacheService.get(cacheKey);
      if (cached) return ResponseUtil.success(res, cached, "Guides retrieved successfully");

      const guides = await prisma.guide.findMany({
        where: { isPublished: true },
        select: LIST_SELECT,
        orderBy: { publishedAt: "desc" },
      });
      CacheService.setBackground(cacheKey, guides, TTL.BRAND);
      return ResponseUtil.success(res, guides, "Guides retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Public: one published guide. Drafts are "not found".
  static async getBySlug(req: Request, res: Response, next: NextFunction) {
    try {
      const { slug } = req.params;
      const cacheKey = `guides:slug:${slug}`;
      const cached = await CacheService.get(cacheKey);
      if (cached) return ResponseUtil.success(res, cached, "Guide retrieved successfully");

      const guide = await prisma.guide.findFirst({ where: { slug, isPublished: true } });
      if (!guide) throw new NotFoundError("Guide not found");

      CacheService.setBackground(cacheKey, guide, TTL.BRAND);
      return ResponseUtil.success(res, guide, "Guide retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Superadmin: every guide, drafts included, most recently edited first.
  static async getAdminList(_req: Request, res: Response, next: NextFunction) {
    try {
      const guides = await prisma.guide.findMany({
        select: { ...LIST_SELECT, isPublished: true, createdAt: true },
        orderBy: { updatedAt: "desc" },
      });
      return ResponseUtil.success(res, guides, "Guides retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  // Superadmin: one guide for the editor, draft or not.
  static async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const guide = await prisma.guide.findUnique({ where: { id: parseId(req.params.id) } });
      if (!guide) throw new NotFoundError("Guide not found");
      return ResponseUtil.success(res, guide, "Guide retrieved successfully");
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const fields = guideFields(req.body ?? {}, true);
      const slug = await uniqueSlug(
        typeof req.body?.slug === "string" && req.body.slug.trim() ? req.body.slug : fields.title!,
      );
      const isPublished = req.body?.isPublished === true;

      const guide = await prisma.guide.create({
        data: {
          ...fields,
          title: fields.title!,
          body: fields.body!,
          slug,
          isPublished,
          publishedAt: isPublished ? new Date() : null,
        },
      });

      await guideChanged();
      return ResponseUtil.success(res, guide, "Guide created successfully", 201);
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id);
      const existing = await prisma.guide.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError("Guide not found");

      const body = req.body ?? {};
      const fields = guideFields(body, false);
      const slug =
        typeof body.slug === "string" && body.slug.trim() ? await uniqueSlug(body.slug, id) : undefined;
      const isPublished = typeof body.isPublished === "boolean" ? body.isPublished : undefined;

      const guide = await prisma.guide.update({
        where: { id },
        data: {
          ...fields,
          slug,
          isPublished,
          // The first publish dates the guide; unpublishing keeps that date.
          publishedAt: isPublished && !existing.publishedAt ? new Date() : undefined,
        },
      });

      await guideChanged();
      return ResponseUtil.success(res, guide, "Guide updated successfully");
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id);
      const guide = await prisma.guide.findUnique({ where: { id } });
      if (!guide) throw new NotFoundError("Guide not found");

      await prisma.guide.delete({ where: { id } });
      if (guide.coverImageUrl) await StorageService.deleteImage(guide.coverImageUrl);

      await guideChanged();
      return ResponseUtil.success(res, null, "Guide deleted successfully");
    } catch (error) {
      next(error);
    }
  }

  // Cover image (multipart/form-data, field "cover"). Replaces any current one.
  static async uploadCover(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id);
      if (!req.file) throw new BadRequestError("Cover image file is required");
      const guide = await prisma.guide.findUnique({ where: { id } });
      if (!guide) throw new NotFoundError("Guide not found");

      const coverImageUrl = await StorageService.uploadImage(req.file, "guides");
      const updated = await prisma.guide.update({ where: { id }, data: { coverImageUrl } });
      if (guide.coverImageUrl) await StorageService.deleteImage(guide.coverImageUrl);

      await guideChanged();
      return ResponseUtil.success(res, updated, "Cover image uploaded successfully");
    } catch (error) {
      next(error);
    }
  }

  static async deleteCover(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id);
      const guide = await prisma.guide.findUnique({ where: { id } });
      if (!guide) throw new NotFoundError("Guide not found");

      const updated = await prisma.guide.update({ where: { id }, data: { coverImageUrl: null } });
      if (guide.coverImageUrl) await StorageService.deleteImage(guide.coverImageUrl);

      await guideChanged();
      return ResponseUtil.success(res, updated, "Cover image removed");
    } catch (error) {
      next(error);
    }
  }
}

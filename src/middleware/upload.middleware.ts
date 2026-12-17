import multer from "multer";
import sharp from "sharp";
import { Request, Response, NextFunction } from "express";
import type { MulterError } from "multer";
import { BadRequestError } from "../utils/customError.util";

const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"];
const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB
const MAX_FILES = 1; // every upload route uses upload.single(...)
const MAX_DIMENSION = 2000; // px — cap the longest edge

// sharp re-encodes these (which drops EXIF/metadata and caps dimensions).
// Animated GIFs are passed through untouched to avoid flattening the animation.
// AVIF is re-encoded as AVIF (sharp keeps the input format).
const REPROCESSABLE = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

// multer's own limit errors (too big, wrong field, too many files) are client
// mistakes. The error handler turns them into a 400 with one of these messages.
const MULTER_MESSAGES: Partial<Record<MulterError["code"], string>> = {
  LIMIT_FILE_SIZE: `Image must be ${MAX_FILE_SIZE / (1024 * 1024)} MB or smaller`,
  LIMIT_FILE_COUNT: "Only one image can be uploaded at a time",
  LIMIT_UNEXPECTED_FILE: "Unexpected file field in the upload",
};

export function multerErrorMessage(code: MulterError["code"]): string {
  return MULTER_MESSAGES[code] ?? "The upload could not be processed";
}

// sharp sniffs the format from the file bytes (magic numbers), not from the
// name or Content-Type, so this is the real type of the upload.
const SHARP_FORMAT_TO_MIME: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

async function detectImageMime(buffer: Buffer): Promise<string | null> {
  try {
    const { format, compression } = await sharp(buffer).metadata();
    // sharp reports AVIF as the HEIF container with AV1 compression. Other HEIF
    // (e.g. iPhone HEIC, compression "hevc") isn't accepted: browsers can't show it.
    if (format === "heif") return compression === "av1" ? "image/avif" : null;
    return (format && SHARP_FORMAT_TO_MIME[format]) ?? null;
  } catch {
    return null; // not an image sharp can read
  }
}

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
  fileFilter: (_req, file, cb) => {
    // Header-level check — client-reported MIME type
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new BadRequestError("Only JPEG, PNG, WebP, AVIF and GIF images are allowed") as any);
    }
    cb(null, true);
  },
});

// Runs after multer. Validates the real file bytes (not just the Content-Type
// header), then strips metadata (EXIF) and caps dimensions by re-encoding through
// sharp. Mutates each file's buffer/size in place so downstream upload uses the
// sanitised image.
export async function validateImageBuffer(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const files: Express.Multer.File[] = req.file
      ? [req.file]
      : Array.isArray(req.files)
      ? (req.files as Express.Multer.File[])
      : Object.values(req.files ?? {}).flat();

    for (const file of files) {
      const mime = await detectImageMime(file.buffer);
      if (!mime || !ALLOWED_MIME_TYPES.includes(mime)) {
        return next(new BadRequestError("Uploaded file is not a valid image"));
      }
      // Store it under its real type, whatever the browser claimed.
      file.mimetype = mime;

      if (REPROCESSABLE.has(mime)) {
        // .rotate() bakes in EXIF orientation before metadata is dropped; sharp
        // strips all other metadata by default. fit:"inside" + withoutEnlargement
        // caps the longest edge without upscaling small images.
        const processed = await sharp(file.buffer, { failOn: "none" })
          .rotate()
          .resize({
            width: MAX_DIMENSION,
            height: MAX_DIMENSION,
            fit: "inside",
            withoutEnlargement: true,
          })
          .toBuffer();

        file.buffer = processed;
        file.size = processed.length;
      }
    }
    next();
  } catch {
    next(new BadRequestError("Could not process uploaded file"));
  }
}

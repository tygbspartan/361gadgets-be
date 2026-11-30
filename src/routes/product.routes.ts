import { Router } from "express";
import { ProductController } from "../controllers/product.controller";
import { authenticate, isAdmin, isSuperadmin } from "../middleware/auth.middleware";
import { upload, validateImageBuffer } from "../middleware/upload.middleware";

const router = Router();

// ==================== PUBLIC ROUTES ====================
router.get("/", ProductController.getAll);
router.get("/discounted", ProductController.getDiscountedProducts);
router.get("/compare", ProductController.compare);
router.get("/slug/:slug", ProductController.getBySlug);
router.get("/:id/images", ProductController.getImages);
router.get("/:id/specifications", ProductController.getSpecifications);

// ==================== ADMIN ROUTES ====================

// Catalogue list for the admin panel: the superadmin manages it; vendors browse it to add offers
router.get("/admin/list", authenticate, isAdmin, ProductController.getAdminProducts);

// Product CRUD: the catalogue is managed by the superadmin only. Vendors can
// read a product (to add their offer) but sell it through /offers.
router.post("/bulk", authenticate, isSuperadmin, ProductController.bulkCreate);
router.post("/", authenticate, isSuperadmin, ProductController.create);
router.get("/:id", authenticate, isAdmin, ProductController.getById);
router.put("/:id", authenticate, isSuperadmin, ProductController.update);
router.delete("/:id", authenticate, isSuperadmin, ProductController.delete);

// Product Images - Specific routes first!
// Upload a file directly (multipart/form-data, field name: "image")
router.post(
  "/:id/images/upload",
  authenticate,
  isSuperadmin,
  upload.single("image"),
  validateImageBuffer,
  ProductController.uploadImage,
);
// Add images by URL (existing behaviour)
router.post("/:id/images", authenticate, isSuperadmin, ProductController.addImages);
router.put(
  "/:id/images/reorder",
  authenticate,
  isSuperadmin,
  ProductController.reorderImages,
);
router.patch(
  "/:id/images/:imageId/primary",
  authenticate,
  isSuperadmin,
  ProductController.setPrimaryImage,
);

// Product Images - Generic parameterized routes last
router.put(
  "/:id/images/:imageId",
  authenticate,
  isSuperadmin,
  ProductController.updateImage,
);
router.delete(
  "/:id/images/:imageId",
  authenticate,
  isSuperadmin,
  ProductController.deleteImage,
);

// Product Specifications - ✅ NEW
router.post(
  "/:id/specifications",
  authenticate,
  isSuperadmin,
  ProductController.addSpecifications,
);
router.put(
  "/:id/specifications/bulk",
  authenticate,
  isSuperadmin,
  ProductController.bulkUpdateSpecifications,
);
router.put(
  "/:id/specifications/:specId",
  authenticate,
  isSuperadmin,
  ProductController.updateSpecification,
);
router.delete(
  "/:id/specifications/:specId",
  authenticate,
  isSuperadmin,
  ProductController.deleteSpecification,
);

export default router;

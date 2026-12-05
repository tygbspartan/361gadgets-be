import { Router } from "express";
import { GuideController } from "../controllers/guide.controller";
import { authenticate, isSuperadmin } from "../middleware/auth.middleware";
import { upload, validateImageBuffer } from "../middleware/upload.middleware";

const router = Router();

// Public: published guides only.
router.get("/", GuideController.getPublished);
router.get("/slug/:slug", GuideController.getBySlug);

// Superadmin: drafts included. "/admin/list" is declared before "/:id".
router.get("/admin/list", authenticate, isSuperadmin, GuideController.getAdminList);
router.get("/:id", authenticate, isSuperadmin, GuideController.getById);
router.post("/", authenticate, isSuperadmin, GuideController.create);
router.put("/:id", authenticate, isSuperadmin, GuideController.update);
router.delete("/:id", authenticate, isSuperadmin, GuideController.delete);

// Cover image (multipart/form-data, field "cover").
router.post("/:id/cover/upload", authenticate, isSuperadmin, upload.single("cover"), validateImageBuffer, GuideController.uploadCover);
router.delete("/:id/cover", authenticate, isSuperadmin, GuideController.deleteCover);

export default router;

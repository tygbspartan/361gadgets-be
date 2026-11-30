import { Router } from "express";
import { VendorController } from "../controllers/vendor.controller";

const router = Router();

// Public vendor directory and vendor pages.
router.get("/", VendorController.list);
router.get("/sitemap/slugs", VendorController.slugs);
router.get("/:slug", VendorController.getBySlug);

export default router;

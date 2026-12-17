const express = require("express");
const SectionController = require("../controllers/SectionController");
const { authenticate, authorize, optionalAuthenticate } = require("../middleware/auth");
const adminOnly = [authenticate, authorize("admin")];

const router = express.Router({ mergeParams: true });

router.get("/:chapterId/sections", optionalAuthenticate, SectionController.getSectionsByChapter);
router.post("/:chapterId/sections", adminOnly, SectionController.createSection);
router.put("/:chapterId/sections/:id", adminOnly, SectionController.updateSection);
router.delete("/:chapterId/sections/:id", adminOnly, SectionController.deleteSection);
router.patch("/:chapterId/sections/:id/toggle-status", adminOnly, SectionController.toggleSectionStatus);

module.exports = router;

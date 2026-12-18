const express = require("express");
const { authenticate, authorize, optionalAuthenticate, isAdminUser } = require("../middleware/auth");
const { pool } = require("../config/database");
const adminOnly = [authenticate, authorize("admin")];

const MediaFile = require("../models/MediaFile");
const router = express.Router();

function buildChapterLabelMap(chapterOrder, titleVal) {
  const prefix = `Ch ${chapterOrder} · `;
  if (titleVal && typeof titleVal === "object") {
    const out = {};
    for (const [lang, txt] of Object.entries(titleVal)) {
      if (typeof txt === "string" && txt.trim()) {
        out[lang] = `${prefix}${txt.trim()}`;
      }
    }
    if (Object.keys(out).length > 0) return out;
  }
  const str = typeof titleVal === "string" ? titleVal.trim() : "";
  return `${prefix}${str || `Chapter ${chapterOrder}`}`;
}

router.get("/", optionalAuthenticate, async (req, res) => {
  try {
    const admin = await isAdminUser(req.user);
    const filters = admin ? req.query : { ...req.query, status: "Published" };
    const mediaFiles = await MediaFile.findAll(filters);
    if (!admin) {
      const { rows: chapters } = await pool.query(
        "SELECT id, chapter_order, title FROM chapters WHERE status = 'Published' ORDER BY chapter_order ASC"
      );
      const chapterById = new Map(
        chapters.map((ch, idx) => [
          Number(ch.id),
          buildChapterLabelMap(ch.chapter_order || idx + 1, ch.title),
        ])
      );
      const fallbackChapter = chapters.length
        ? buildChapterLabelMap(chapters[0].chapter_order || 1, chapters[0].title)
        : null;

      for (const item of mediaFiles) {
        if (item.thumbnail && typeof item.thumbnail === "object" && item.thumbnail.preview) {
          item.thumbnail = item.thumbnail.preview;
        }
        if (item.content_file && typeof item.content_file === "object") {
          const cf = item.content_file;
          if (!cf.url && (cf.filename || cf.contentFileName)) {
            const fn = cf.filename || cf.contentFileName;
            cf.url = fn.startsWith("/uploads/") ? fn : `/uploads/${fn}`;
          }
        }
        const rawRelated = Array.isArray(item.related_chapters) ? item.related_chapters : [];
        item.related_chapter_ids = rawRelated;
        const mapped = rawRelated
          .map((entry) => {
            if (typeof entry === "number" || (typeof entry === "string" && /^\d+$/.test(entry.trim()))) {
              return chapterById.get(Number(entry)) || null;
            }
            return entry;
          })
          .filter(Boolean);
        if (mapped.length === 0 && fallbackChapter) {
          mapped.push(fallbackChapter);
        }
        item.related_chapters = mapped;
      }
    }
    res.json(mediaFiles);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.post("/", adminOnly, async (req, res) => {
  try {
    const mediaFile = await MediaFile.create(req.body);
    res.status(201).json(mediaFile);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/:id", adminOnly, async (req, res) => {
  try {
    const mediaFile = await MediaFile.update(req.params.id, req.body);
    if (!mediaFile) return res.status(404).json({ message: "Media file not found" });
    res.json(mediaFile);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

router.delete("/:id", adminOnly, async (req, res) => {
  try {
    const mediaFile = await MediaFile.delete(req.params.id);
    if (!mediaFile) return res.status(404).json({ message: "Media file not found" });
    res.json(mediaFile);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;

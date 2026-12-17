const express = require("express");
const {
  getNotes,
  getBookmarks,
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  createNote,
  updateNote,
  deleteNote,
  createBookmark,
  deleteBookmark,
  attachUser,
} = require("../controllers/notesController");
const { authenticate, authorize } = require("../middleware/auth");
const adminOnly = [authenticate, authorize("admin")];

const router = express.Router();

// Optional auth: tokens present scope the listing to that user.
router.get("/notes", authenticate, getNotes);
router.get("/bookmarks", authenticate, getBookmarks);
router.get("/note-categories", getCategories);

// Category management stays behind admin (admin web owns it).
router.post("/note-categories", adminOnly, createCategory);
router.put("/note-categories/:id", adminOnly, updateCategory);
router.delete("/note-categories/:id", adminOnly, deleteCategory);

// Mobile note + bookmark writes, always user-scoped.
router.post("/notes", authenticate, createNote);
router.put("/notes/:id", authenticate, updateNote);
router.delete("/notes/:id", authenticate, deleteNote);
router.post("/bookmarks", authenticate, createBookmark);
router.delete("/bookmarks/:id", authenticate, deleteBookmark);

module.exports = router;

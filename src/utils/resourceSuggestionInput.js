const CATEGORY_NAMES = new Map([
  ["book", "Book"],
  ["audio", "Audio"],
  ["music", "Music"],
  ["movie", "Movies"],
  ["movies", "Movies"],
]);

class SuggestionError extends Error {
  constructor(message, field, status = 400) {
    super(message);
    this.field = field;
    this.status = status;
  }
}

function normalizeCategory(value) {
  if (value == null) return null;
  const category = typeof value === "string" && CATEGORY_NAMES.get(value.trim().toLowerCase());
  if (!category) throw new SuggestionError("Category must be Book, Audio, Music, or Movies.", "category");
  return category;
}

function normalizeLink(value) {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const link = typeof value === "string" ? value.trim() : "";
  const url = URL.canParse(link) ? new URL(link) : null;
  if (link.length > 2048 || !/^https?:\/\//i.test(link) || /[\u0000-\u0020\u007f\\]/.test(link) ||
      !url?.hostname || url.username || url.password) {
    throw new SuggestionError("Enter a full http:// or https:// URL without credentials.", "link");
  }
  return link;
}

module.exports = { normalizeCategory, normalizeLink, SuggestionError };

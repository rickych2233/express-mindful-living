const { pool } = require("../config/database");
const MediaFile = require("./MediaFile");
const { normalizeCategory, normalizeLink, SuggestionError } = require("../utils/resourceSuggestionInput");

const PAGE_SIZE = 20;

class ResourceSuggestion {
  static async create({ title, link, category, userId }) {
    const { rows } = await pool.query(
      `INSERT INTO resources (title, caption, category, status, content_type, is_suggestion, suggested_by)
       VALUES ($1, $2, $3, 'Suggested', 'Link', TRUE, $4)
       RETURNING id, title, caption, caption AS link, category, status, content_type,
                 thumbnail, content_texts, content_files, created_at`,
      [title, link, category || "Suggested", userId],
    );
    return rows[0];
  }

  static async listPending(before) {
    const { rows } = await pool.query(
      `SELECT r.id, r.title, r.caption AS link, NULLIF(r.category, 'Suggested') AS category,
              r.status, r.created_at, u.name AS suggested_by
       FROM resources AS r
       LEFT JOIN users AS u ON u.id = r.suggested_by
       WHERE r.is_suggestion AND r.status = 'Suggested'
         AND ($1::integer IS NULL OR r.id < $1)
       ORDER BY r.id DESC
       LIMIT $2`,
      [before, PAGE_SIZE + 1],
    );
    const items = rows.slice(0, PAGE_SIZE);
    return { items, nextCursor: rows.length > PAGE_SIZE ? items.at(-1).id : null };
  }

  static async review(id, reviewerId, { action, category, link, author }) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const { rows: [suggestion] } = await db.query(
        `SELECT title, caption, category, status FROM resources
         WHERE id = $1 AND is_suggestion FOR UPDATE`,
        [id],
      );
      if (!suggestion) throw new SuggestionError("Suggestion not found.", undefined, 404);
      if (suggestion.status !== "Suggested") {
        throw new SuggestionError("This suggestion has already been reviewed.", undefined, 409);
      }

      let mediaId = null;
      let reviewedCategory = suggestion.category;
      if (action === "approve") {
        reviewedCategory = normalizeCategory(category ?? (
          suggestion.category === "Suggested" ? null : suggestion.category
        ));
        if (!reviewedCategory) throw new SuggestionError("Select a category to publish.", "category");
        const publicationLink = normalizeLink(link === undefined ? suggestion.caption : link);
        if (!publicationLink) throw new SuggestionError("Add a link to publish.", "link");

        const media = await MediaFile.create({
          name: suggestion.title,
          author: author?.trim() || null,
          format: "Link",
          category: reviewedCategory === "Movies" ? "Movie" : reviewedCategory,
          status: "Published",
          contentFile: { name: suggestion.title, url: publicationLink },
        }, db);
        mediaId = media.id;
      }

      const { rows: [review] } = await db.query(
        `UPDATE resources
         SET status = $2, category = $3, reviewed_by = $4,
             reviewed_at = NOW(), published_media_id = $5
         WHERE id = $1
         RETURNING id, status, NULLIF(category, 'Suggested') AS category, reviewed_at, published_media_id`,
        [id, action === "approve" ? "Approved" : "Rejected", reviewedCategory, reviewerId, mediaId],
      );
      await db.query("COMMIT");
      return review;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
}

module.exports = ResourceSuggestion;

const { pool } = require("../config/database");

class Chapter {
  static async compactOrder(db = pool) {
    const remaining = await db.query(
      `SELECT id, chapter_order FROM chapters ORDER BY chapter_order ASC, id ASC`
    );
    const rows = remaining.rows;
    const hasGap = rows.some((row, idx) => Number(row.chapter_order) !== idx + 1);
    if (!hasGap) return rows.length;

    for (let i = 0; i < rows.length; i++) {
      await db.query(
        `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
        [-(i + 1), rows[i].id]
      );
    }
    for (let i = 0; i < rows.length; i++) {
      await db.query(
        `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
        [i + 1, rows[i].id]
      );
    }
    return rows.length;
  }

  static async create(chapterData, db = pool) {
    const { title, description, status = "Drafted", sections, thumbnail } = chapterData;

    const count = await Chapter.compactOrder(db);
    const nextOrder = count + 1;

    const query = `
      INSERT INTO chapters (chapter_order, title, description, status, thumbnail)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `;

    const result = await db.query(query, [nextOrder, title, description, status, thumbnail || null]);
    const chapter = result.rows[0];

    // Create initial sections if provided
    if (Array.isArray(sections) && sections.length > 0) {
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        await db.query(
          `INSERT INTO sections (chapter_id, section_order, title, description, type, status)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            chapter.id,
            i + 1,
            sec.title || `Section ${i + 1}`,
            sec.description || "",
            sec.type || "Text",
            sec.status || "Drafted",
          ]
        );
      }
      chapter.section_count = sections.length;
    } else {
      chapter.section_count = 0;
    }

    return chapter;
  }

  static async findAll() {
    const query = `
      SELECT c.*,
        COALESCE(s.section_count, 0)::int as section_count,
        COALESCE((SELECT json_agg(json_build_object('id', sec.id, 'chapter_id', sec.chapter_id, 'section_order', sec.section_order, 'title', sec.title, 'description', sec.description, 'type', sec.type, 'status', sec.status, 'duration', (SELECT CASE
          WHEN bool_and(trim(sc.duration) ~* '^[0-9]+[[:space:]]*(min|mins|minute|minutes)$')
          THEN sum(substring(trim(sc.duration) from '^[0-9]+')::integer)::text || ' mins'
          ELSE string_agg(sc.duration, ', ' ORDER BY sc.content_order)
        END FROM section_contents sc WHERE sc.section_id = sec.id AND sc.duration IS NOT NULL)) ORDER BY sec.section_order) FROM sections sec WHERE sec.chapter_id = c.id), '[]'::json) AS sections
      FROM chapters c
      LEFT JOIN (
        SELECT chapter_id, COUNT(*) as section_count
        FROM sections
        GROUP BY chapter_id
      ) s ON c.id = s.chapter_id
      ORDER BY c.chapter_order ASC
    `;

    const result = await pool.query(query);
    return result.rows;
  }

  static async findById(id) {
    const query = `
      SELECT c.*,
        COALESCE(s.section_count, 0)::int as section_count
      FROM chapters c
      LEFT JOIN (
        SELECT chapter_id, COUNT(*) as section_count
        FROM sections
        GROUP BY chapter_id
      ) s ON c.id = s.chapter_id
      WHERE c.id = $1
    `;

    const result = await pool.query(query, [id]);
    return result.rows[0];
  }

  static async update(id, chapterData, db = pool) {
    const { title, description, status, thumbnail } = chapterData;

    const query = `
      UPDATE chapters
      SET title = $1, description = $2, status = $3, thumbnail = COALESCE($4, thumbnail)
      WHERE id = $5
      RETURNING *
    `;

    const result = await db.query(query, [title, description, status, thumbnail || null, id]);
    return result.rows[0];
  }

  static async getPublishedPosition(chapterOrder, chapterId, db = pool) {
    const query = `
      SELECT COUNT(*)::int AS position
      FROM chapters
      WHERE status = 'Published'
        AND (chapter_order < $1 OR (chapter_order = $1 AND id <= $2))
    `;
    const result = await db.query(query, [chapterOrder, chapterId]);
    return Number(result.rows[0]?.position ?? 0);
  }

  static async delete(id) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const result = await client.query(
        `DELETE FROM chapters WHERE id = $1 RETURNING *`,
        [id]
      );
      const deleted = result.rows[0];

      if (deleted) {
        const remaining = await client.query(
          `SELECT id FROM chapters ORDER BY chapter_order ASC, id ASC`
        );
        const ids = remaining.rows.map((row) => row.id);

        // Two-step negative-then-positive renumbering prevents UNIQUE(chapter_order) collisions
        for (let i = 0; i < ids.length; i++) {
          await client.query(
            `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
            [-(i + 1), ids[i]]
          );
        }
        for (let i = 0; i < ids.length; i++) {
          await client.query(
            `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
            [i + 1, ids[i]]
          );
        }
      }

      await client.query("COMMIT");
      return deleted;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  static async toggleStatus(id) {
    const query = `
      UPDATE chapters
      SET status = CASE
        WHEN status = 'Published' THEN 'Drafted'
        ELSE 'Published'
      END
      WHERE id = $1
      RETURNING *
    `;

    const result = await pool.query(query, [id]);
    return result.rows[0];
  }

  static async setStatus(id, status) {
    const query = `
      UPDATE chapters
      SET status = $1
      WHERE id = $2
      RETURNING *
    `;

    const result = await pool.query(query, [status, id]);
    return result.rows[0];
  }

  static async reorder(chapterIds) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      // Step 1: Set to negative to avoid UNIQUE constraint violations during swap
      for (let i = 0; i < chapterIds.length; i++) {
        await client.query(
          `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
          [-(i + 1), chapterIds[i]]
        );
      }
      
      // Step 2: Set to the actual positive sequence
      for (let i = 0; i < chapterIds.length; i++) {
        await client.query(
          `UPDATE chapters SET chapter_order = $1 WHERE id = $2`,
          [i + 1, chapterIds[i]]
        );
      }
      
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}

module.exports = Chapter;

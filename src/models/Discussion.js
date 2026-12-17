const { pool } = require("../config/database");

class Discussion {
  static async findAll(filters = {}, viewerId = null) {
    const values = [];
    // is_resonated: the viewer's own like state. Anonymous reads get a
    // literal false (admin and mobile read this endpoint without a token);
    // authenticated reads get EXISTS on discussion_resonances.
    const resonanceSelect = viewerId
      ? `EXISTS (SELECT 1 FROM discussion_resonances x WHERE x.discussion_id = d.id AND x.user_id = $1)`
      : `FALSE`;
    if (viewerId) values.push(viewerId);
    let query = `SELECT d.*, c.title AS chapter_title, COALESCE(d.avatar, u.avatar_url) AS avatar,
      (SELECT count(*)::int FROM discussion_replies r WHERE r.discussion_id = d.id) AS reply_count,
      ${resonanceSelect} AS is_resonated
      FROM discussions d
      LEFT JOIN users u ON u.id = d.user_id
      LEFT JOIN chapters c ON c.id = d.chapter_id
      WHERE TRUE`;
    if (filters.category) {
      values.push(filters.category);
      query += ` AND d.category = $${values.length}`;
    }
    if (filters.chapter_id) { values.push(filters.chapter_id); query += ` AND d.chapter_id = $${values.length}`; }
    query += " ORDER BY d.created_at DESC";
    const result = await pool.query(query, values);
    return result.rows;
  }

  static async create(data) {
    const { name, avatar, message, date, category, category_color, resonated, user_id, chapter_id = null } = data;
    const result = await pool.query(
      `WITH published_chapter AS (
         SELECT id, title FROM chapters WHERE id = $9::integer AND status = 'Published' FOR SHARE
       ), inserted AS (
         INSERT INTO discussions (name, avatar, message, date, category, category_color, resonated, user_id, chapter_id)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9::integer
         WHERE $9::integer IS NULL OR EXISTS (SELECT 1 FROM published_chapter)
         RETURNING *
       )
       SELECT d.*, c.title AS chapter_title
       FROM inserted d LEFT JOIN published_chapter c ON c.id = d.chapter_id`,
      [name, avatar, message, date, category, category_color, resonated, user_id, chapter_id]
    );
    return result.rows[0];
  }

  static async update(id, data) {
    // Column whitelist — never interpolate raw body keys into SQL.
    const allowed = ["message", "category", "category_color"];
    const fields = [];
    const values = [];
    let idx = 1;

    for (const key of allowed) {
      if (data[key] === undefined) continue;
      if (data[key] !== undefined) {
        fields.push(`${key} = $${idx}`);
        values.push(data[key]);
        idx++;
      }
    }

    if (fields.length === 0) return null;

    values.push(id);
    const query = `UPDATE discussions SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
    
    const result = await pool.query(query, values);
    return result.rows[0];
  }

  static async delete(id) {
    const result = await pool.query("DELETE FROM discussions WHERE id = $1 RETURNING *", [id]);
    return result.rows[0];
  }
}

module.exports = Discussion;

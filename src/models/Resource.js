const { pool } = require("../config/database");

class Resource {
  static async create(resourceData) {
    const { title, caption, category, status, thumbnail, content_type, content_texts, content_files } = resourceData;
    const query = `
      INSERT INTO resources (title, caption, category, status, thumbnail, content_type, content_texts, content_files)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `;
    const values = [
      title,
      caption,
      category,
      status || 'Drafted',
      typeof thumbnail === 'object' && thumbnail !== null ? JSON.stringify(thumbnail) : thumbnail || null,
      content_type || 'Text',
      typeof content_texts === 'object' && content_texts !== null ? JSON.stringify(content_texts) : content_texts || '{}',
      typeof content_files === 'object' && content_files !== null ? JSON.stringify(content_files) : content_files || '{}'
    ];
    const { rows } = await pool.query(query, values);
    return rows[0];
  }

  static async findAll(options = {}) {
    let query = "SELECT id, title, caption, category, status, thumbnail, content_type, content_texts, content_files, created_at FROM resources";
    const conditions = ["NOT is_suggestion"];
    const values = [];

    if (options.category) {
      values.push(options.category);
      conditions.push(`category = $${values.length}`);
    }
    if (options.status) {
      values.push(options.status);
      conditions.push(`status = $${values.length}`);
    }

    query += " WHERE " + conditions.join(" AND ");
    
    query += " ORDER BY created_at DESC";

    const { rows } = await pool.query(query, values);
    return rows;
  }

  static async update(id, updates) {
    const allowedFields = ["title", "caption", "category", "status", "thumbnail", "content_type", "content_texts", "content_files"];
    const setClause = [];
    const values = [];
    let paramIndex = 1;

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        setClause.push(`${field} = $${paramIndex}`);
        const val = updates[field];
        values.push(typeof val === 'object' && val !== null ? JSON.stringify(val) : val);
        paramIndex++;
      }
    }

    if (setClause.length === 0) return null;

    values.push(id);
    const query = `
      UPDATE resources
      SET ${setClause.join(", ")}
      WHERE id = $${paramIndex} AND NOT is_suggestion
      RETURNING *
    `;
    const { rows } = await pool.query(query, values);
    return rows[0];
  }

  static async delete(id) {
    const query = "DELETE FROM resources WHERE id = $1 AND NOT is_suggestion RETURNING *";
    const { rows } = await pool.query(query, [id]);
    return rows[0];
  }
}

module.exports = Resource;

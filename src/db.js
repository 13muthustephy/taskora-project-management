const mysql = require('mysql2/promise');
const fs = require('fs');

const tls = process.env.DB_SSL === 'true'
  ? { rejectUnauthorized: true, ...(process.env.DB_SSL_CA_PATH ? { ca: fs.readFileSync(process.env.DB_SSL_CA_PATH) } : {}) }
  : undefined;
const dbOptions = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'taskora_db',
  waitForConnections: true,
  connectionLimit: 10,
  dateStrings: true,
  ...(tls ? { ssl: tls } : {}),
  ...(process.env.DB_SERVER_PUBLIC_KEY_PATH ? { serverPublicKey: fs.readFileSync(process.env.DB_SERVER_PUBLIC_KEY_PATH) } : {})
};
const pool = mysql.createPool(dbOptions);

const requiredColumns = {
  users: ['id','email','username','display_name','password_hash','bio','avatar_url','created_at','updated_at'],
  projects: ['id','name','description','color','start_date','due_date','archived','created_by','created_at','updated_at'],
  project_members: ['project_id','user_id','role','joined_at'],
  tasks: ['id','project_id','title','description','status','priority','assignee_id','created_by','start_date','due_date','position','created_at','updated_at'],
  task_comments: ['id','task_id','author_id','body','created_at','updated_at'],
  notifications: ['id','user_id','project_id','task_id','kind','message','read_at','created_at'],
  activity_logs: ['id','project_id','user_id','action','detail','created_at'],
  password_reset_tokens: ['id','user_id','token_hash','expires_at','used_at','created_at']
};

async function initialize() {
  const tables = Object.keys(requiredColumns);
  const [columns] = await pool.execute(
    `SELECT TABLE_NAME,COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${tables.map(() => '?').join(',')})`,
    tables
  );
  const existing = new Map();
  for (const column of columns) {
    if (!existing.has(column.TABLE_NAME)) existing.set(column.TABLE_NAME, new Set());
    existing.get(column.TABLE_NAME).add(column.COLUMN_NAME);
  }
  const missingTables = tables.filter(table => !existing.has(table));
  const incompatible = [];
  for (const [table, expected] of Object.entries(requiredColumns)) {
    if (!existing.has(table)) continue;
    const missing = expected.filter(column => !existing.get(table).has(column));
    if (missing.length) incompatible.push(`${table}: ${missing.join(', ')}`);
  }
  if (missingTables.length || incompatible.length) {
    const problems = [...(missingTables.length ? [`tables missing: ${missingTables.join(', ')}`] : []), ...incompatible];
    throw new Error(`taskora_db does not match the existing TASKORA schema (${problems.join('; ')}). No application data was modified.`);
  }

  // Add only the project status metadata the existing schema does not have.
  // The default labels existing projects Active without rewriting any rows.
  const [statusColumn] = await pool.execute(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='projects' AND COLUMN_NAME='status'`
  );
  if (!statusColumn.length) {
    await pool.query(`ALTER TABLE projects ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'Active' AFTER name`);
  }

  // Keep the existing application-owned `sessions` table intact. The express
  // session store uses its own, namespaced table and never alters that table.
  await pool.query(`CREATE TABLE IF NOT EXISTS taskora_sessions_v1 (
    session_id varchar(128) COLLATE utf8mb4_bin NOT NULL,
    expires int unsigned NOT NULL,
    data mediumtext COLLATE utf8mb4_bin,
    PRIMARY KEY (session_id)
  ) ENGINE=InnoDB`);
}

module.exports = { pool, initialize, dbOptions };

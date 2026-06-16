const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');

let DB_PATH;

// 获取可写的数据目录（打包后 asar 内部不可写入）
function getDataDir() {
  // 判断是否运行在 asar 打包环境
  const isAsar = __dirname.includes('app.asar');
  if (isAsar) {
    try {
      const { app } = require('electron');
      return path.join(app.getPath('userData'), 'data');
    } catch (e) {
      // 如果 app 尚未就绪，用 APPDATA 兜底
      const base = process.env.APPDATA ||
                   process.env.XDG_DATA_HOME ||
                   path.join(process.env.HOME || __dirname, '.local', 'share');
      return path.join(base, 'LinuxView', 'data');
    }
  } else {
    // 开发模式：使用项目目录下的 data 文件夹
    return path.join(__dirname, '../../data');
  }
}

// 确保 data 目录存在
const dataDir = getDataDir();
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
DB_PATH = path.join(dataDir, 'linuxview.db');

let db;

function getDB() {
  if (!db) db = new Database(DB_PATH);
  return db;
}

async function initDB() {
  const database = getDB();

  // 开启 WAL 模式提升性能
  database.pragma('journal_mode = WAL');
  database.pragma('foreign_keys = ON');

  // 服务器连接配置表
  database.exec(`
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER DEFAULT 22,
      username TEXT NOT NULL,
      auth_type TEXT DEFAULT 'password',
      password TEXT,
      private_key TEXT,
      passphrase TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 管理用户表（Web 登录用户）
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      home_only INTEGER DEFAULT 0,
      allowed_path TEXT DEFAULT '/',
      blacklist TEXT DEFAULT '[]',
      allowed_connections TEXT DEFAULT '[]',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 快捷脚本表
  database.exec(`
    CREATE TABLE IF NOT EXISTS scripts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT DEFAULT 'shell',
      command TEXT NOT NULL,
      description TEXT,
      connection_id TEXT,
      group_name TEXT DEFAULT '默认分组',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // 兼容旧表：没有 group_name 列的则添加
  try { database.exec(`ALTER TABLE scripts ADD COLUMN group_name TEXT DEFAULT '默认分组'`); } catch(e) {}

  // 审计日志表
  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  
  // 审计日志索引（按时间倒序查询）
  try {
    database.exec(`CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)`);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs(user_id)`);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action)`);
  } catch (e) {
    // 索引可能已存在，忽略错误
  }
  
  // 回收站表
  database.exec(`
    CREATE TABLE IF NOT EXISTS trash (
      id TEXT PRIMARY KEY,
      conn_id TEXT NOT NULL,
      original_path TEXT NOT NULL,
      trash_path TEXT NOT NULL,
      file_type TEXT DEFAULT 'file',
      deleted_by TEXT NOT NULL,
      deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  
  // 回收站索引
  try {
    database.exec(`CREATE INDEX IF NOT EXISTS idx_trash_conn_id ON trash(conn_id)`);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_trash_deleted_at ON trash(deleted_at DESC)`);
  } catch (e) {
    // 索引可能已存在，忽略错误
  }

  // ===== 软件授权表 =====
  database.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL,
      activation_code TEXT NOT NULL,
      activated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // 兼容旧表：如果表中还没有则添加 index
  try {
    database.exec(`CREATE INDEX IF NOT EXISTS idx_licenses_machine_id ON licenses(machine_id)`);
  } catch (e) {}

  // 创建默认 admin 账号（密码: admin123）
  const existingAdmin = database.prepare('SELECT id FROM users WHERE username = ?').get('admin');
  if (!existingAdmin) {
    const { v4: uuidv4 } = require('uuid');
    const hash = bcrypt.hashSync('admin123', 10);
    database.prepare(`
      INSERT INTO users (id, username, password_hash, role, home_only, allowed_path, blacklist, allowed_connections)
      VALUES (?, ?, ?, 'admin', 0, '/', '[]', '[]')
    `).run(uuidv4(), 'admin', hash);
    console.log('✅ 已创建默认管理员账号: admin / admin123');
  }

  console.log('✅ 数据库初始化完成:', DB_PATH);
}

module.exports = { getDB, initDB };

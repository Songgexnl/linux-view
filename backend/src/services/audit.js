const { getDB } = require('./db');
const { v4: uuidv4 } = require('uuid');

// 操作类型常量
const ACTIONS = {
  LOGIN: 'login',
  LOGOUT: 'logout',
  LOGIN_FAIL: 'login_fail',
  FILE_UPLOAD: 'file_upload',
  FILE_DOWNLOAD: 'file_download',
  FILE_DELETE: 'file_delete',
  FILE_RENAME: 'file_rename',
  FILE_MKDIR: 'file_mkdir',
  FILE_TOUCH: 'file_touch',
  FILE_SAVE: 'file_save',
  CONN_CREATE: 'conn_create',
  CONN_UPDATE: 'conn_update',
  CONN_DELETE: 'conn_delete',
  CONN_TEST: 'conn_test',
  USER_CREATE: 'user_create',
  USER_UPDATE: 'user_update',
  USER_DELETE: 'user_delete',
  USER_CHANGE_PWD: 'user_change_pwd',
  SCRIPT_RUN: 'script_run',
  SCRIPT_CREATE: 'script_create',
  SCRIPT_UPDATE: 'script_update',
  SCRIPT_DELETE: 'script_delete',
};

// 记录审计日志
function logAction(userId, username, action, detail, req) {
  try {
    const db = getDB();
    const id = uuidv4();
    const ipAddress = req ? (req.ip || req.connection?.remoteAddress || req.headers['x-forwarded-for'] || '') : '';
    const userAgent = req ? (req.headers['user-agent'] || '') : '';
    
    db.prepare(`
      INSERT INTO audit_logs (id, user_id, username, action, detail, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, username, action, detail ? JSON.stringify(detail) : null, ipAddress, userAgent);
  } catch (err) {
    console.error('[Audit] 记录日志失败:', err.message);
  }
}

// 查询审计日志
function getLogs(options = {}) {
  const db = getDB();
  const { userId, action, keyword, startTime, endTime, page = 1, pageSize = 20 } = options;
  
  let where = 'WHERE 1=1';
  const params = [];
  
  if (userId) {
    where += ' AND user_id = ?';
    params.push(userId);
  }
  
  if (action) {
    where += ' AND action = ?';
    params.push(action);
  }
  
  if (keyword) {
    where += ' AND (username LIKE ? OR detail LIKE ?)';
    params.push(`%${keyword}%`, `%${keyword}%`);
  }
  
  if (startTime) {
    where += ' AND created_at >= ?';
    params.push(startTime);
  }
  
  if (endTime) {
    where += ' AND created_at <= ?';
    params.push(endTime);
  }
  
  // 查询总数
  const total = db.prepare(`SELECT COUNT(*) as count FROM audit_logs ${where}`).get(...params).count;
  
  // 分页查询
  const offset = (page - 1) * pageSize;
  const logs = db.prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
  
  // 解析 detail JSON
  logs.forEach(log => {
    if (log.detail) {
      try {
        log.detail = JSON.parse(log.detail);
      } catch (e) {
        // 保持原样
      }
    }
  });
  
  return { total, logs, page, pageSize };
}

module.exports = { ACTIONS, logAction, getLogs };

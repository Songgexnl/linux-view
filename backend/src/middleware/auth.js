const jwt = require('jsonwebtoken');
const { getDB } = require('../services/db');

const JWT_SECRET = process.env.JWT_SECRET || 'linuxview-secret-key-2024';

/**
 * JWT 鉴权中间件
 */
function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: '未授权，请先登录' });
  }

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    
    // JWT 有效但用户可能已被删除（如数据库重建导致 UUID 变化）
    const db = getDB();
    const userExists = db.prepare('SELECT id FROM users WHERE id = ?').get(payload.id);
    if (!userExists) {
      return res.status(401).json({ error: '用户不存在，请重新登录' });
    }
    
    req.user = payload;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token 无效或已过期' });
  }
}

/**
 * 管理员权限中间件
 */
function requireAdmin(req, res, next) {
  if (req.user && req.user.role === 'admin') return next();
  return res.status(403).json({ error: '需要管理员权限' });
}

module.exports = { authenticate, requireAdmin, JWT_SECRET };

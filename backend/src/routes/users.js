const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { getDB } = require('../services/db');
const { requireAdmin } = require('../middleware/auth');

// 获取所有用户（管理员）
router.get('/', requireAdmin, (req, res) => {
  const db = getDB();
  const users = db.prepare(`
    SELECT id, username, role, home_only, allowed_path, blacklist, allowed_connections, created_at
    FROM users ORDER BY created_at DESC
  `).all();
  res.json(users);
});

// 创建用户
router.post('/', requireAdmin, (req, res) => {
  const { username, password, role, homeOnly, allowedPath, blacklist, allowedConnections } = req.body;
  if (!username || !password) return res.status(400).json({ error: '用户名和密码不能为空' });

  const db = getDB();
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) return res.status(400).json({ error: '用户名已存在' });

  const id = uuidv4();
  const hash = bcrypt.hashSync(password, 10);
  db.prepare(`
    INSERT INTO users (id, username, password_hash, role, home_only, allowed_path, blacklist, allowed_connections)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, username, hash,
    role || 'user',
    homeOnly ? 1 : 0,
    allowedPath || '/',
    JSON.stringify(blacklist || []),
    JSON.stringify(allowedConnections || [])
  );

  res.json({ id, username, role: role || 'user' });
});

// 更新用户
router.put('/:id', requireAdmin, (req, res) => {
  const { password, role, homeOnly, allowedPath, blacklist, allowedConnections } = req.body;
  const db = getDB();

  if (password) {
    const hash = bcrypt.hashSync(password, 10);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.params.id);
  }

  // 动态构建 UPDATE，只更新前端明确传入的字段（防止 role 被意外覆盖）
  const fields = [];
  const values = [];
  if (role !== undefined)      { fields.push('role = ?'); values.push(role); }
  if (homeOnly !== undefined)  { fields.push('home_only = ?'); values.push(homeOnly ? 1 : 0); }
  if (allowedPath !== undefined) { fields.push('allowed_path = ?'); values.push(allowedPath); }
  if (blacklist !== undefined) { fields.push('blacklist = ?'); values.push(JSON.stringify(blacklist)); }
  if (allowedConnections !== undefined) { fields.push('allowed_connections = ?'); values.push(JSON.stringify(allowedConnections)); }

  if (fields.length > 0) {
    values.push(req.params.id);
    db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  res.json({ success: true });
});

// 删除用户
router.delete('/:id', requireAdmin, (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: '不能删除自己' });
  }
  const db = getDB();
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// 修改自己的密码
router.post('/change-password', (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '参数缺失' });

  const db = getDB();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(oldPassword, user.password_hash)) {
    return res.status(400).json({ error: '旧密码错误' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.id);
  res.json({ success: true });
});

module.exports = router;

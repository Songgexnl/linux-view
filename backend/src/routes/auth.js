const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getDB } = require('../services/db');
const { JWT_SECRET } = require('../middleware/auth');
const { logAction, ACTIONS } = require('../services/audit');

// 登录
router.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: '用户名和密码不能为空' });
  }

  const db = getDB();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    // 记录登录失败
    logAction(null, username, ACTIONS.LOGIN_FAIL, { reason: '用户名或密码错误' }, req);
    return res.status(401).json({ error: '用户名或密码错误' });
  }

  // 记录登录成功
  logAction(user.id, user.username, ACTIONS.LOGIN, null, req);

  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role },
    JWT_SECRET,
    { expiresIn: '24h' }
  );

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      homeOnly: user.home_only,
      allowedPath: user.allowed_path,
    }
  });
});

// 获取当前用户信息
router.get('/me', require('../middleware/auth').authenticate, (req, res) => {
  const db = getDB();
  const user = db.prepare('SELECT id, username, role, home_only, allowed_path, blacklist, allowed_connections FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  res.json(user);
});

module.exports = router;

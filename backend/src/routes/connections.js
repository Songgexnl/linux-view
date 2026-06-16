const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../services/db');
const { getConnection, closeConnection } = require('../services/ssh');
const { requireAdmin } = require('../middleware/auth');
const { encrypt, decrypt } = require('../services/crypto');

// 获取所有连接（脱敏返回）
router.get('/', (req, res) => {
  const db = getDB();
  let connections;
  if (req.user.role === 'admin') {
    connections = db.prepare(`
      SELECT id, name, host, port, username, auth_type, created_at FROM connections ORDER BY created_at DESC
    `).all();
  } else {
    // 普通用户只返回被授权的连接
    const user = db.prepare('SELECT allowed_connections FROM users WHERE id = ?').get(req.user.id);
    let allowed = [];
    try { allowed = JSON.parse(user.allowed_connections || '[]'); } catch (e) {}
    if (allowed.length === 0) {
      connections = db.prepare(`
        SELECT id, name, host, port, username, auth_type, created_at FROM connections ORDER BY created_at DESC
      `).all();
    } else {
      const placeholders = allowed.map(() => '?').join(',');
      connections = db.prepare(`
        SELECT id, name, host, port, username, auth_type, created_at FROM connections WHERE id IN (${placeholders})
      `).all(...allowed);
    }
  }
  res.json(connections);
});

// 创建连接
router.post('/', requireAdmin, (req, res) => {
  const { name, host, port, username, auth_type, password, private_key, passphrase } = req.body;
  if (!name || !host || !username) return res.status(400).json({ error: '名称、主机和用户名不能为空' });

  const db = getDB();
  const id = uuidv4();
  db.prepare(`
    INSERT INTO connections (id, name, host, port, username, auth_type, password, private_key, passphrase)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, name, host, port || 22, username, auth_type || 'password',
    password ? encrypt(password) : null,
    private_key ? encrypt(private_key) : null,
    passphrase ? encrypt(passphrase) : null
  );

  res.json({ id, name, host, port: port || 22, username, auth_type: auth_type || 'password' });
});

// 更新连接
router.put('/:id', requireAdmin, (req, res) => {
  const { name, host, port, username, auth_type, password, private_key, passphrase } = req.body;
  const db = getDB();

  const updates = [];
  const values = [];
  if (name) { updates.push('name = ?'); values.push(name); }
  if (host) { updates.push('host = ?'); values.push(host); }
  if (port) { updates.push('port = ?'); values.push(port); }
  if (username) { updates.push('username = ?'); values.push(username); }
  if (auth_type) { updates.push('auth_type = ?'); values.push(auth_type); }
  // 密码和私钥需要加密存储
  if (password !== undefined) { updates.push('password = ?'); values.push(password ? encrypt(password) : null); }
  if (private_key !== undefined) { updates.push('private_key = ?'); values.push(private_key ? encrypt(private_key) : null); }
  if (passphrase !== undefined) { updates.push('passphrase = ?'); values.push(passphrase ? encrypt(passphrase) : null); }
  updates.push('updated_at = CURRENT_TIMESTAMP');

  values.push(req.params.id);
  db.prepare(`UPDATE connections SET ${updates.join(', ')} WHERE id = ?`).run(...values);

  // 关闭旧连接，下次会重连
  closeConnection(req.params.id);
  res.json({ success: true });
});

// 删除连接
router.delete('/:id', requireAdmin, (req, res) => {
  closeConnection(req.params.id);
  const db = getDB();
  db.prepare('DELETE FROM connections WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// 测试连接
router.post('/:id/test', async (req, res) => {
  const db = getDB();
  const config = db.prepare('SELECT * FROM connections WHERE id = ?').get(req.params.id);
  if (!config) return res.status(404).json({ error: '连接不存在' });

  // 解密敏感信息
  const decryptedConfig = {
    ...config,
    password: config.password ? decrypt(config.password) : null,
    private_key: config.private_key ? decrypt(config.private_key) : null,
    passphrase: config.passphrase ? decrypt(config.passphrase) : null,
  };

  // 用新连接测试，不影响连接池
  const { Client } = require('ssh2');
  const conn = new Client();

  const timeout = setTimeout(() => {
    conn.end();
    res.status(504).json({ error: '连接超时' });
  }, 8000);

  const sshConfig = {
    host: decryptedConfig.host,
    port: decryptedConfig.port || 22,
    username: decryptedConfig.username,
    readyTimeout: 7000,
  };
  if (decryptedConfig.auth_type === 'key' && decryptedConfig.private_key) {
    sshConfig.privateKey = decryptedConfig.private_key;
    if (decryptedConfig.passphrase) sshConfig.passphrase = decryptedConfig.passphrase;
  } else {
    sshConfig.password = decryptedConfig.password;
  }

  conn.on('ready', () => {
    clearTimeout(timeout);
    conn.end();
    res.json({ success: true, message: '连接成功' });
  }).on('error', err => {
    clearTimeout(timeout);
    res.status(400).json({ error: '连接失败: ' + err.message });
  }).connect(sshConfig);
});


/**
 * 初始化默认连接（不存在则插入，已存在则跳过）
 * @param {Object} data - { name, host, port, username, auth_type, password, private_key, passphrase }
 * @returns {Object|null} { id, name, host } 或 null（已存在）
 */
function initDefaultConnection(data) {
  if (!data || !data.name || !data.host || !data.username) {
    console.warn('⚠️ initDefaultConnection: 数据不完整，跳过');
    return null;
  }

  const db = getDB();
  // 查找已存在的连接（host + port + username 唯一确定一个连接）
  const existing = db.prepare('SELECT id FROM connections WHERE host = ? AND port = ? AND username = ?')
    .get(data.host, data.port || 22, data.username);

  if (existing) {
    console.log(`ℹ️  默认连接已存在: ${data.name} (${data.host}), id=${existing.id}`);

    // 清理历史遗留的重复连接（保留最早的那条）
    const duplicates = db.prepare(
      'SELECT id FROM connections WHERE host = ? AND port = ? AND username = ? AND id != ? ORDER BY created_at ASC'
    ).all(data.host, data.port || 22, data.username, existing.id);
    if (duplicates.length > 0) {
      const deleteIds = duplicates.map(d => d.id);
      db.prepare(`DELETE FROM connections WHERE id IN (${deleteIds.map(() => '?').join(',')})`).run(...deleteIds);
      console.log(`🧹 已清理 ${duplicates.length} 条重复连接`);
    }

    return { id: existing.id, name: data.name, host: data.host };
  }

  const id = uuidv4();
  db.prepare(`
    INSERT INTO connections (id, name, host, port, username, auth_type, password, private_key, passphrase)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, data.name, data.host, data.port || 22, data.username, data.auth_type || 'password',
    encrypt(data.password), encrypt(data.private_key), encrypt(data.passphrase));

  console.log(`✅ 默认连接已添加: ${data.name} (${data.host})`);
  return { id, name: data.name, host: data.host };
}

module.exports = router;
module.exports.initDefaultConnection = initDefaultConnection;

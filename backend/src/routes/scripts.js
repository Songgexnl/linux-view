const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../services/db');
const { getConnection } = require('../services/ssh');
const { checkConnectionPermission } = require('../services/permission');
const { decryptConnection } = require('../services/crypto');

function getConnConfig(connId) {
  const db = getDB();
  const config = db.prepare('SELECT * FROM connections WHERE id = ?').get(connId);
  if (!config) return null;
  // 解密敏感字段
  return decryptConnection(config);
}

// 获取所有脚本
router.get('/', (req, res) => {
  const db = getDB();
  const scripts = db.prepare('SELECT * FROM scripts ORDER BY group_name, created_at DESC').all();
  res.json(scripts);
});

// 获取所有分组
router.get('/groups', (req, res) => {
  const db = getDB();
  const groups = db.prepare('SELECT DISTINCT group_name FROM scripts ORDER BY group_name').all();
  res.json(groups.map(g => g.group_name));
});

// 创建分组（默认有一个空脚本占位）
router.post('/groups', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: '分组名称不能为空' });
  res.json({ success: true, name });
});

// 重命名分组
router.put('/groups', (req, res) => {
  const { oldName, newName } = req.body;
  if (!oldName || !newName) return res.status(400).json({ error: '参数不完整' });
  const db = getDB();
  db.prepare('UPDATE scripts SET group_name = ? WHERE group_name = ?').run(newName, oldName);
  res.json({ success: true });
});

// 删除分组（组内脚本移回默认分组）
router.delete('/groups', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: '分组名称不能为空' });
  const db = getDB();
  db.prepare('UPDATE scripts SET group_name = ? WHERE group_name = ?').run('默认分组', name);
  res.json({ success: true });
});

// 创建脚本
router.post('/', (req, res) => {
  const { name, type, command, description, connection_id, group_name } = req.body;
  if (!name || !command) return res.status(400).json({ error: '脚本名称和命令不能为空' });

  const db = getDB();
  const id = uuidv4();
  db.prepare(`
    INSERT INTO scripts (id, name, type, command, description, connection_id, group_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, type || 'shell', command, description || '', connection_id || null, group_name || '默认分组');

  res.json({ id, name, type, command, description, connection_id, group_name });
});

// 更新脚本
router.put('/:id', (req, res) => {
  const { name, type, command, description, connection_id, group_name } = req.body;
  const db = getDB();
  db.prepare(`
    UPDATE scripts SET name = ?, type = ?, command = ?, description = ?, connection_id = ?, group_name = ?
    WHERE id = ?
  `).run(name, type || 'shell', command, description || '', connection_id || null, group_name || '默认分组', req.params.id);
  res.json({ success: true });
});

// 删除脚本
router.delete('/:id', (req, res) => {
  const db = getDB();
  db.prepare('DELETE FROM scripts WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// 执行脚本（SSE 流式输出）
router.post('/:id/run', async (req, res) => {
  const { connId } = req.body;
  const db = getDB();
  const script = db.prepare('SELECT * FROM scripts WHERE id = ?').get(req.params.id);
  if (!script) return res.status(404).json({ error: '脚本不存在' });

  const targetConnId = connId || script.connection_id;
  if (!targetConnId) return res.status(400).json({ error: '请指定执行连接' });

  if (!checkConnectionPermission(req.user.id, targetConnId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  const config = getConnConfig(targetConnId);
  if (!config) return res.status(404).json({ error: '连接配置不存在' });

  // SSE 响应
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (data, event = 'log') => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const conn = await getConnection(targetConnId, config);

    let cmd = script.command;

    send({ text: `> 执行脚本: ${script.name}\n> 命令: ${cmd}\n`, type: 'info' });

    conn.exec(cmd, { pty: false }, (err, stream) => {
      if (err) {
        send({ text: '执行失败: ' + err.message, type: 'error' }, 'error');
        return res.end();
      }

      stream.on('data', data => {
        send({ text: data.toString(), type: 'stdout' });
      });

      stream.stderr.on('data', data => {
        send({ text: data.toString(), type: 'stderr' });
      });

      stream.on('close', code => {
        send({ text: `\n> 进程退出，退出码: ${code}`, type: 'exit', code }, 'done');
        res.end();
      });

      req.on('close', () => {
        stream.close();
      });
    });
  } catch (err) {
    send({ text: 'SSH 连接失败: ' + err.message, type: 'error' }, 'error');
    res.end();
  }
});

// 快速执行自定义命令
router.post('/exec', async (req, res) => {
  const { connId, command } = req.body;
  if (!connId || !command) return res.status(400).json({ error: '缺少参数' });

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  const config = getConnConfig(connId);
  if (!config) return res.status(404).json({ error: '连接配置不存在' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (data, event = 'log') => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const conn = await getConnection(connId, config);
    send({ text: `> ${command}\n`, type: 'info' });

    conn.exec(command, (err, stream) => {
      if (err) {
        send({ text: err.message, type: 'error' }, 'error');
        return res.end();
      }

      stream.on('data', d => send({ text: d.toString(), type: 'stdout' }));
      stream.stderr.on('data', d => send({ text: d.toString(), type: 'stderr' }));
      stream.on('close', code => {
        send({ text: `\n> 完成 (${code})`, type: 'exit', code }, 'done');
        res.end();
      });

      req.on('close', () => stream.close());
    });
  } catch (err) {
    send({ text: err.message, type: 'error' }, 'error');
    res.end();
  }
});

module.exports = router;

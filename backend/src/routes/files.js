const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const { getDB } = require('../services/db');
const { getConnection, forceNewSFTP, closeConnection } = require('../services/ssh');
const { checkPathPermission, checkConnectionPermission } = require('../services/permission');
const { decryptConnection } = require('../services/crypto');
const { logAction, ACTIONS } = require('../services/audit');
const multer = require('multer');
const path = require('path');
const os = require('os');
const fs = require('fs');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 500 * 1024 * 1024,    // 单文件上限 500MB
    files: 5000,                     // 最多 5000 个文件
    fieldSize: 100 * 1024 * 1024,    // 单字段上限 100MB
  },
});

// SFTP 操作包装函数（带超时）
function sftpOpWithTimeout(res, opFn, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) reject(new Error('操作超时，请检查 SSH 连接'));
    }, timeoutMs);
    opFn((err, result) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    });
  });
}

function sftpVoidOpWithTimeout(res, opFn, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) reject(new Error('操作超时，请检查 SSH 连接'));
    }, timeoutMs);
    opFn((err) => { clearTimeout(timer); if (err) reject(err); else resolve(); });
  });
}

// 检测是否为连接级错误（需要重建 SSH 连接）
function isConnectionError(err) {
  const msg = (err?.message || '').toLowerCase();
  return msg.includes('not connected') ||
    msg.includes('sftp session') ||
    msg.includes('session termination') ||
    msg.includes('subsystem') ||
    msg.includes('socket') ||
    msg.includes('connection reset') ||
    msg.includes('econnreset') ||
    msg.includes('broken pipe') ||
    msg.includes('no response from server') ||
    msg.includes('通道获取超时');
}

// 逐连接操作队列：防止同一连接上的并发请求互相干扰
// 多个请求同时操作同一个 SSH 连接时，按顺序依次执行
const connOpQueues = new Map();

function getConnOpQueue(connId) {
  let queue = connOpQueues.get(connId);
  if (!queue) {
    let chain = Promise.resolve();
    queue = {
      enqueue: (fn) => {
        const prev = chain;
        // 等待前一个操作完成，无论成功失败都继续执行下一个
        const next = prev.then(
          () => fn(),
          () => fn()
        );
        // 链式错误捕捉：前一个操作的失败不影响后续操作执行
        chain = next.catch(() => {});
        return next;
      }
    };
    connOpQueues.set(connId, queue);
  }
  return queue;
}

// 通用 SFTP 重试执行器（完全重写）
// 策略：
//   - Phase 1（会话创建）：获取 SSH 连接 + 创建 SFTP 会话 → 失败则一定是连接损坏，重建 SSH
//   - Phase 2（操作执行）：执行 SFTP 操作 → 失败分连接级错误（重建 SSH）和业务错误（直接重试）
//   - 串行化：同一连接的操作排队执行，防止并发冲突
async function withSFTPRetry(res, connId, config, operationName, opFn, maxRetries = 3) {
  // 通过操作队列串行化同一连接上的请求
  const queue = getConnOpQueue(connId);
  return await queue.enqueue(async () => {
    let lastError = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // ----- Phase 1: 获取 SSH 连接 + 创建 SFTP 会话 -----
      let sftp = null;
      try {
        const conn = await getConnection(connId, config);
        sftp = await forceNewSFTP(connId, conn);
      } catch (sessionErr) {
        // SFTP 会话创建失败 → SSH 连接已损坏，必须重建
        // (forceNewSFTP 内部已清理连接池，这里只需等待)
        lastError = sessionErr;
        console.warn(`[Files] ${operationName} 尝试 ${attempt + 1}/${maxRetries} 失败(SFTP): ${sessionErr.message}`);
        await new Promise(r => setTimeout(r, 500));
        if (attempt < maxRetries - 1) continue;
        throw lastError;
      }

      // ----- Phase 2: 执行 SFTP 操作 -----
      try {
        return await opFn(sftp);
      } catch (opErr) {
        lastError = opErr;
        console.warn(`[Files] ${operationName} 尝试 ${attempt + 1}/${maxRetries} 失败(操作): ${opErr.message}`);
        // 操作级错误：如果是连接问题则重建 SSH
        if (isConnectionError(opErr)) {
          closeConnection(connId);
          await new Promise(r => setTimeout(r, 500));
        }
        if (attempt < maxRetries - 1) continue;
        throw lastError;
      }
    }
  });
}

// 获取连接配置的辅助函数（自动解密敏感字段）
function getConnConfig(connId) {
  const db = getDB();
  const config = db.prepare('SELECT * FROM connections WHERE id = ?').get(connId);
  if (!config) return null;
  // 解密敏感字段
  return decryptConnection(config);
}

// 目录列表缓存（中期 TTL，平衡实时性和性能）
// 参考 FinalShell：缓存目录内容，避免重复读取远程目录
const listCache = new Map();
const LIST_CACHE_TTL = 30000; // 30秒缓存（FinalShell 风格）

function getCachedList(cacheKey) {
  const cached = listCache.get(cacheKey);
  if (cached && Date.now() - cached.time < LIST_CACHE_TTL) {
    return cached.data;
  }
  listCache.delete(cacheKey);
  return null;
}

function setCachedList(cacheKey, data) {
  listCache.set(cacheKey, { data, time: Date.now() });
  // 清理过期缓存（简单清理策略）
  if (listCache.size > 100) {
    for (const [key, val] of listCache.entries()) {
      if (Date.now() - val.time > LIST_CACHE_TTL) {
        listCache.delete(key);
      }
    }
  }
}

// 列出目录内容
// 策略：放弃 SFTP 池化（并发不稳定），改用每次新建 SFTP 会话 + 自动重试
router.get('/list', async (req, res) => {
  let { connId, path: dirPath = '/' } = req.query;

  // 路径规范化：移除双斜杠、去掉结尾斜杠（保留根路径 /）
  dirPath = dirPath.replace(/\/+/g, '/').replace(/\/$/, '') || '/';

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }
  if (!checkPathPermission(req.user.id, dirPath)) {
    return res.status(403).json({ error: '无权访问此目录' });
  }

  // 检查缓存
  const cacheKey = `${connId}:${dirPath}`;
  const cached = getCachedList(cacheKey);
  if (cached) {
    return res.json(cached);
  }

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    // 尝试读取目录（最多重试 3 次，每次重建 SFTP 会话，连接级错误时重建 SSH）
    let list = null;
    list = await withSFTPRetry(res, connId, config, 'list', (sftp) =>
      sftpOpWithTimeout(res, (cb) => sftp.readdir(dirPath, cb))
    );

    if (!list) throw new Error('无法读取目录，请检查连接状态');

    const items = list
      .filter(item => item.filename !== '.' && item.filename !== '..')
      .map(item => {
        const fullPath = dirPath === '/' ? '/' + item.filename : dirPath + '/' + item.filename;
        return {
          name: item.filename,
          type: item.longname.startsWith('d') ? 'dir' : (item.longname.startsWith('l') ? 'link' : 'file'),
          size: item.attrs.size,
          mtime: item.attrs.mtime * 1000,
          permissions: item.longname.substring(0, 10),
          fullPath,
        };
      })
      .sort((a, b) => {
        if (a.type === 'dir' && b.type !== 'dir') return -1;
        if (a.type !== 'dir' && b.type === 'dir') return 1;
        return a.name.localeCompare(b.name);
      });

    // 缓存结果
    setCachedList(cacheKey, items);
    res.json(items);
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] list 失败: connId=${connId}, path=${dirPath}, error=${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: '读取目录失败: ' + errMsg });
  }
});

// 文件内容缓存（短期 TTL）
const contentCache = new Map();
const CONTENT_CACHE_TTL = 5000; // 5秒缓存

function getCachedContent(cacheKey) {
  const cached = contentCache.get(cacheKey);
  if (cached && Date.now() - cached.time < CONTENT_CACHE_TTL) {
    return cached.data;
  }
  contentCache.delete(cacheKey);
  return null;
}

function setCachedContent(cacheKey, data) {
  contentCache.set(cacheKey, { data, time: Date.now() });
  // 清理过期缓存
  if (contentCache.size > 50) {
    for (const [key, val] of contentCache.entries()) {
      if (Date.now() - val.time > CONTENT_CACHE_TTL) {
        contentCache.delete(key);
      }
    }
  }
}

// 读取文件内容
router.get('/content', async (req, res) => {
  const { connId, path: filePath } = req.query;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, filePath)) return res.status(403).json({ error: '无权访问此文件' });

  // 检查缓存（基于路径和修改时间）
  const cacheKey = `${connId}:${filePath}`;
  const cached = getCachedContent(cacheKey);
  if (cached) {
    return res.json(cached);
  }

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    const stats = await withSFTPRetry(res, connId, config, 'stat', (sftp) =>
      sftpOpWithTimeout(res, (cb) => sftp.stat(filePath, cb))
    );
    if (stats.size > 10 * 1024 * 1024) {
      return res.status(413).json({ error: '文件超过 10MB，请下载后编辑' });
    }

    let content;
    await withSFTPRetry(res, connId, config, 'read', (sftp) => {
      const chunks = [];
      const stream = sftp.createReadStream(filePath);
      return new Promise((resolve, reject) => {
        stream.on('data', d => chunks.push(d));
        stream.on('error', e => reject(e));
        stream.on('end', () => {
          content = Buffer.concat(chunks).toString('utf8');
          resolve();
        });
        setTimeout(() => reject(new Error('读取超时')), 30000);
      });
    });

    const result = { content, size: stats.size };
    
    // 缓存结果
    setCachedContent(cacheKey, result);
    res.json(result);
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] content 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 保存文件内容（使用 fastPut 优化，类似 FinalShell）
router.post('/save', async (req, res) => {
  const { connId, path: filePath, content } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, filePath)) return res.status(403).json({ error: '无权访问此文件' });

  let tmpPath = null;
  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    // 优化：使用 fastPut（先写本地临时文件，再上传）
    tmpPath = path.join(os.tmpdir(), `save-${Date.now()}-${path.basename(filePath)}`);
    await fs.promises.writeFile(tmpPath, content, 'utf8');

    await withSFTPRetry(res, connId, config, 'save', (sftp) =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('保存超时（30s）'));
        }, 30000);
        sftp.fastPut(tmpPath, filePath, (err) => {
          clearTimeout(timeout);
          if (err) reject(err);
          else resolve();
        });
      })
    );

    // 清除文件内容缓存
    contentCache.delete(`${connId}:${filePath}`);
    // 清除父目录列表缓存
    const parentDir = filePath.substring(0, filePath.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${parentDir}`);

    res.json({ success: true, message: '保存成功' });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] save 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  } finally {
    // 清理临时文件
    if (tmpPath) {
      fs.promises.unlink(tmpPath).catch(() => {});
    }
  }
});

// 下载文件
router.get('/download', async (req, res) => {
  const { connId, path: filePath } = req.query;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, filePath)) return res.status(403).json({ error: '无权下载此文件' });

  let stream;
  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    // 下载使用 forceNewSFTP + 重试
    await withSFTPRetry(res, connId, config, 'download', async (sftpInstance) => {
      const filename = path.basename(filePath);
      const safeAscii = filename.replace(/[^\x00-\x7F]/g, '_');
      res.setHeader('Content-Disposition',
        `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.setHeader('Content-Type', 'application/octet-stream');

      stream = sftpInstance.createReadStream(filePath);
      stream.on('error', (e) => {
        if (!res.headersSent) res.status(500).json({ error: e.message });
        else res.destroy(e);
      });
      stream.pipe(res);
      return new Promise((resolve) => stream.on('end', resolve));
    });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] download 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
    else if (stream) stream.destroy(err);
  }
});

// 上传文件
router.post('/upload', upload.single('file'), async (req, res) => {
  const { connId, targetDir } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, targetDir)) return res.status(403).json({ error: '无权上传到此目录' });

  if (!req.file) return res.status(400).json({ error: '未收到上传文件' });

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    const remotePath = (targetDir === '/' ? '' : targetDir) + '/' + req.file.originalname;

    // 记录审计日志
    logAction(req.user.id, req.user.username, ACTIONS.FILE_UPLOAD, {
      connId,
      targetDir,
      fileName: req.file.originalname,
      fileSize: req.file.size,
      remotePath,
    }, req);

    // 用 fastPut：先把 buffer 写成本地临时文件，再用 sftp.fastPut 上传
    const tmpPath = path.join(os.tmpdir(), `upload-${Date.now()}-${req.file.originalname}`);
    await fs.promises.writeFile(tmpPath, req.file.buffer);

    try {
      await withSFTPRetry(res, connId, config, 'upload', (sftp) =>
        new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error('上传超时（60s），请检查网络和目标目录权限'));
          }, 60000);
          sftp.fastPut(tmpPath, remotePath, (err) => {
            clearTimeout(timeout);
            if (err) reject(err);
            else resolve();
          });
        })
      );
    } finally {
      fs.promises.unlink(tmpPath).catch(() => {});
    }

    res.json({ success: true, path: remotePath });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] upload 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 上传文件夹（批量）：接收多个文件及各自的相对路径
// 优化策略：
//   1. 复用 SFTP 会话：整个批次只创建一次 SFTP 会话，大幅减少握手开销
//   2. 去重创建目录：相同目录只 mkdir 一次（递归创建），避免重复请求
//   3. 并发上传：每次并行上传 CONCURRENCY 个文件，充分利用带宽
//   4. SFTP 宕机自动重建：会话异常时自动重建，不影响后续批次
//   5. 容错隔离：单个文件失败不影响同批其他文件
router.post('/upload-batch', upload.array('files', 5000), async (req, res) => {
  const { connId, targetDir } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, targetDir)) return res.status(403).json({ error: '无权上传到此目录' });

  if (!req.files || !req.files.length) return res.status(400).json({ error: '未收到上传文件' });

  // 解析 relativePaths（JSON 数组字符串）
  let relativePaths = [];
  try {
    relativePaths = JSON.parse(req.body.relativePaths || '[]');
  } catch (_) {}

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    const results = { uploaded: 0, failed: 0, errors: [], files: [] };
    const CONCURRENCY = 4; // 同时上传的文件数

    // 构建上传条目 + 收集需要创建的目录（去重）
    const dirsToCreate = new Set();
    const entries = [];

    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      const relPath = (relativePaths[i] || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const baseDir = targetDir === '/' ? '' : targetDir;
      const remotePath = relPath ? `${baseDir}/${relPath}/${file.originalname}` : `${baseDir}/${file.originalname}`;
      const dirPath = remotePath.substring(0, remotePath.lastIndexOf('/'));

      dirsToCreate.add(dirPath);
      entries.push({ file, remotePath, dirPath });
    }

    // ---- Phase 1: 获取 SSH + 创建 SFTP 会话（整个批次复用一个） ----
    const conn = await getConnection(connId, config);
    let sftpState = { sftp: await forceNewSFTP(connId, conn) };

    // ---- Phase 2: 去重创建目录（递归批量创建） ----
    for (const dirPath of dirsToCreate) {
      const dirs = dirPath.split('/').filter(Boolean);
      if (dirs.length === 0) continue;
      for (let i = 0; i < dirs.length; i++) {
        const partial = '/' + dirs.slice(0, i + 1).join('/');
        try {
          await new Promise((resolve) => {
            sftpState.sftp.mkdir(partial, () => resolve());
          });
        } catch (_) {
          // 忽略 mkdir 错误（目录已存在不影响上传）
        }
      }
    }

    // ---- Phase 3: 并发上传 ----
    async function uploadSingle(entry) {
      const { file, remotePath } = entry;
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const tmpPath = path.join(os.tmpdir(), `batch-${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`);

      try {
        await fs.promises.writeFile(tmpPath, file.buffer);
      } catch (e) {
        return { ok: false, name: file.originalname, size: file.size, error: '写临时文件失败: ' + e.message };
      }

      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('上传超时（60s）')), 60000);
          sftpState.sftp.fastPut(tmpPath, remotePath, (err) => {
            clearTimeout(timeout);
            if (err) reject(err);
            else resolve();
          });
        });
        return { ok: true, name: file.originalname, size: file.size };
      } catch (e) {
        // SFTP 连接级错误 → 标记会话需要重建
        const msg = (e.message || '').toLowerCase();
        if (msg.includes('not connected') || msg.includes('socket') ||
            msg.includes('econnreset') || msg.includes('broken pipe') ||
            msg.includes('session')) {
          sftpState.broken = true;
          try { sftpState.sftp._closed = true; } catch (_) {}
        }
        return { ok: false, name: file.originalname, size: file.size, error: e.message };
      } finally {
        fs.promises.unlink(tmpPath).catch(() => {});
      }
    }

    // 分批并发上传，每批结束后检查 SFTP 健康状态
    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      // SFTP 损坏 → 自动重建
      if (sftpState.broken || sftpState.sftp._closed) {
        try {
          const newConn = await getConnection(connId, config);
          sftpState.sftp = await forceNewSFTP(connId, newConn);
          sftpState.broken = false;
          console.log(`[Files] upload-batch: SFTP 已重建 (connId=${connId})`);
        } catch (rebuildErr) {
          // 重建失败，标记剩余文件全部失败
          for (let j = i; j < entries.length; j++) {
            const f = entries[j].file;
            results.failed++;
            results.errors.push({ file: f.originalname, error: 'SFTP 连接断开且无法重建: ' + rebuildErr.message });
            results.files.push({ name: f.originalname, size: f.size, status: 'error', error: 'SFTP 连接断开' });
          }
          break;
        }
      }

      const batch = entries.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map(uploadSingle));

      for (const r of batchResults) {
        if (r.ok) {
          results.uploaded++;
          results.files.push({ name: r.name, size: r.size, status: 'success' });
        } else {
          results.failed++;
          results.errors.push({ file: r.name, error: r.error });
          results.files.push({ name: r.name, size: r.size, status: 'error', error: r.error });
        }
      }
    }

    // 清除目标目录缓存
    listCache.delete(`${connId}:${targetDir}`);

    res.json({ success: true, uploaded: results.uploaded, failed: results.failed, errors: results.errors, files: results.files });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] upload-batch 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 创建目录
router.post('/mkdir', async (req, res) => {
  const { connId, path: dirPath } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, dirPath)) return res.status(403).json({ error: '无权在此位置创建目录' });

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    await withSFTPRetry(res, connId, config, 'mkdir', (sftp) =>
      sftpVoidOpWithTimeout(res, (cb) => sftp.mkdir(dirPath, cb))
    );
    
    // 清除父目录缓存
    const parentDir = dirPath.substring(0, dirPath.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${parentDir}`);
    
    res.json({ success: true });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] mkdir 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 删除文件/目录（移到回收站）
router.delete('/delete', async (req, res) => {
  const { connId, path: targetPath, type } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, targetPath)) return res.status(403).json({ error: '无权删除此文件' });

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });
    const conn = await getConnection(connId, config);

    // 记录审计日志
    logAction(req.user.id, req.user.username, ACTIONS.FILE_DELETE, {
      connId,
      targetPath,
      type,
    }, req);

    // 创建回收站目录（如果不存在）
    const trashDir = '/.linuxview-trash';
    await new Promise((resolve) => {
      conn.exec(`mkdir -p "${trashDir}"`, (err) => resolve());
    });

    // 生成回收站中的文件名（带时间戳和原路径）
    const timestamp = Date.now();
    const encodedPath = Buffer.from(targetPath).toString('base64').replace(/[=\/]/g, '_');
    const trashName = `${timestamp}_${encodedPath}`;
    const trashPath = `${trashDir}/${trashName}`;

    // 移动到回收站
    await new Promise((resolve, reject) => {
      conn.exec(`mv "${targetPath.replace(/"/g, '\\"')}" "${trashPath.replace(/"/g, '\\"')}"`, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        stream.on('data', d => out += d);
        stream.stderr.on('data', d => out += d);
        stream.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(out || '移动到回收站失败'));
        });
      });
    });

    // 记录回收站信息到数据库（用于恢复）
    const db = getDB();
    const { v4: uuidv4 } = require('uuid');
    db.prepare(`
      INSERT INTO trash (id, conn_id, original_path, trash_path, file_type, deleted_by, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(uuidv4(), connId, targetPath, trashPath, type || 'file', req.user.id);

    // 清除父目录缓存
    const parentDir = targetPath.substring(0, targetPath.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${parentDir}`);
    contentCache.delete(`${connId}:${targetPath}`);

    res.json({ success: true, message: '已移到回收站' });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] delete 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 获取回收站列表
router.get('/trash', async (req, res) => {
  const { connId } = req.query;
  if (!connId) return res.status(400).json({ error: '缺少连接 ID' });

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  try {
    const db = getDB();
    const items = db.prepare(`
      SELECT t.*, u.username as deleted_by_name
      FROM trash t
      LEFT JOIN users u ON t.deleted_by = u.id
      WHERE t.conn_id = ?
      ORDER BY deleted_at DESC
    `).all(connId);

    // 解码原路径
    items.forEach(item => {
      try {
        item.original_path_decoded = Buffer.from(item.original_path, 'base64').toString();
      } catch (e) {
        item.original_path_decoded = item.original_path;
      }
    });

    res.json(items);
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] trash list 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 从回收站恢复文件
router.post('/trash/restore', async (req, res) => {
  const { connId, trashId } = req.body;
  if (!connId || !trashId) return res.status(400).json({ error: '参数缺失' });

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  try {
    const db = getDB();
    const item = db.prepare('SELECT * FROM trash WHERE id = ? AND conn_id = ?').get(trashId, connId);
    if (!item) return res.status(404).json({ error: '回收站项目不存在' });

    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });
    const conn = await getConnection(connId, config);

    // 从回收站移回原位置
    await new Promise((resolve, reject) => {
      conn.exec(`mv "${item.trash_path.replace(/"/g, '\\"')}" "${item.original_path.replace(/"/g, '\\"')}"`, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        stream.on('data', d => out += d);
        stream.stderr.on('data', d => out += d);
        stream.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(out || '恢复失败'));
        });
      });
    });

    // 删除回收站记录
    db.prepare('DELETE FROM trash WHERE id = ?').run(trashId);

    // 清除相关缓存
    const parentDir = item.original_path.substring(0, item.original_path.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${parentDir}`);

    res.json({ success: true, message: '恢复成功' });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] restore 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 从回收站永久删除
router.delete('/trash/:id', async (req, res) => {
  const { connId } = req.query;
  const trashId = req.params.id;

  if (!connId || !trashId) return res.status(400).json({ error: '参数缺失' });

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  try {
    const db = getDB();
    const item = db.prepare('SELECT * FROM trash WHERE id = ? AND conn_id = ?').get(trashId, connId);
    if (!item) return res.status(404).json({ error: '回收站项目不存在' });

    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });
    const conn = await getConnection(connId, config);

    // 永久删除回收站中的文件
    await new Promise((resolve, reject) => {
      conn.exec(`rm -rf "${item.trash_path.replace(/"/g, '\\"')}"`, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        stream.on('data', d => out += d);
        stream.stderr.on('data', d => out += d);
        stream.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(out || '永久删除失败'));
        });
      });
    });

    // 删除回收站记录
    db.prepare('DELETE FROM trash WHERE id = ?').run(trashId);

    res.json({ success: true, message: '永久删除成功' });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] permanent delete 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 重命名/移动
router.post('/rename', async (req, res) => {
  const { connId, oldPath, newPath } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, oldPath)) return res.status(403).json({ error: '无权访问源路径' });
  if (!checkPathPermission(req.user.id, newPath)) return res.status(403).json({ error: '无权访问目标路径' });

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    await withSFTPRetry(res, connId, config, 'rename', (sftp) =>
      sftpVoidOpWithTimeout(res, (cb) => sftp.rename(oldPath, newPath, cb))
    );
    
    // 清除相关目录缓存
    const oldParent = oldPath.substring(0, oldPath.lastIndexOf('/')) || '/';
    const newParent = newPath.substring(0, newPath.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${oldParent}`);
    if (oldParent !== newParent) {
      listCache.delete(`${connId}:${newParent}`);
    }
    
    res.json({ success: true });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] rename 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 创建新文件
router.post('/touch', async (req, res) => {
  const { connId, path: filePath } = req.body;

  if (!checkConnectionPermission(req.user.id, connId)) return res.status(403).json({ error: '无权访问此连接' });
  if (!checkPathPermission(req.user.id, filePath)) return res.status(403).json({ error: '无权在此位置创建文件' });

  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    await withSFTPRetry(res, connId, config, 'touch', (sftp) =>
      sftpVoidOpWithTimeout(res, (cb) => {
        const stream = sftp.createWriteStream(filePath);
        stream.on('error', cb);
        stream.on('close', () => cb());
        stream.end();
      })
    );

    // 清除父目录缓存
    const parentDir = filePath.substring(0, filePath.lastIndexOf('/')) || '/';
    listCache.delete(`${connId}:${parentDir}`);
    
    res.json({ success: true });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] touch 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

// 连接预热端点（提前建立 SSH 连接和 SFTP 会话，匹配 FinalShell 标准）
router.post('/warmup', async (req, res) => {
  const { connId } = req.body;
  
  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }
  
  try {
    const config = getConnConfig(connId);
    if (!config) return res.status(404).json({ error: '连接不存在' });

    const startTime = Date.now();
    await withSFTPRetry(res, connId, config, 'warmup', async (sftp) => {
      // warmup just needs a working SFTP session
    });
    const elapsed = Date.now() - startTime;
    
    res.json({ 
      success: true, 
      message: '连接预热成功', 
      time: elapsed + 'ms',
    });
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`[Files] warmup 失败: ${errMsg}`);
    if (!res.headersSent) res.status(500).json({ error: errMsg });
  }
});

module.exports = router;

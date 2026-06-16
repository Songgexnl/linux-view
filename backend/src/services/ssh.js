const { Client } = require('ssh2');
const { performance } = require('perf_hooks');

// 连接池：Map<connId, Client>
const pool = new Map();
// 连接配置缓存
const configCache = new Map();
// SFTP 会话池：Map<connId, SFTP> - 复用 SFTP 会话
const sftpPool = new Map();
// 性能日志（调试用）
const enablePerfLog = process.env.DEBUG_SSH === '1';

function perfLog(...args) {
  if (enablePerfLog) {
    console.log(`[SSH Performance]`, ...args);
  }
}

/**
 * 获取或创建 SSH 连接
 * @param {string} connId 连接 ID
 * @param {object} config SSH 配置
 */
function getConnection(connId, config) {
  const startTime = performance.now();
  const existing = pool.get(connId);
  // 检查连接是否还活着
  if (existing && existing._sock && !existing._sock.destroyed && existing._state === 'authenticated') {
    perfLog(`getConnection(${connId}) - reused existing connection, time: ${(performance.now() - startTime).toFixed(2)}ms`);
    return Promise.resolve(existing);
  }

  // 清理可能的僵尸连接
  if (existing) {
    try { existing.end(); } catch(e) {}
    pool.delete(connId);
    sftpPool.delete(connId); // 清理对应的 SFTP 会话
  }

  return new Promise((resolve, reject) => {
    const conn = new Client();
    perfLog(`getConnection(${connId}) - creating new connection...`);

    const sshConfig = {
      host: config.host,
      port: config.port || 22,
      username: config.username,
      readyTimeout: 15000,
      // FinalShell 优化关键：启用压缩和保活
      compress: true,                    // 启用 zlib 压缩（显著提升文本文件传输速度）
      keepaliveInterval: 10000,         // 每 10 秒发送一次 keepalive
      keepaliveCountMax: 3,             // 最多 3 次无响应后断开
      // 优先使用快速算法（匹配 FinalShell 配置）
      algorithms: {
        cipher: [
          'aes128-gcm',                 // 最快的加密算法
          'aes256-gcm',
          'aes128-ctr',
          'aes192-ctr',
          'aes256-ctr',
        ],
        compress: [
          'zlib@openssh.com',           // OpenSSH 压缩（FinalShell 使用）
          'zlib',
        ],
        mac: [
          'hmac-sha2-256-etm',         // 快速 MAC
          'hmac-sha2-512-etm',
        ],
      },
    };

    if (config.auth_type === 'key' && config.private_key) {
      sshConfig.privateKey = config.private_key;
      if (config.passphrase) sshConfig.passphrase = config.passphrase;
    } else {
      sshConfig.password = config.password;
    }

    conn.on('ready', () => {
      pool.set(connId, conn);
      configCache.set(connId, config);
      resolve(conn);
    });

    conn.on('error', (err) => {
      pool.delete(connId);
      sftpPool.delete(connId);
      reject(err);
    });

    conn.on('end', () => {
      pool.delete(connId);
      sftpPool.delete(connId);
    });

    conn.on('close', () => {
      pool.delete(connId);
      sftpPool.delete(connId);
    });

    conn.connect(sshConfig);
  });
}

/**
 * 关闭指定连接
 */
function closeConnection(connId) {
  const conn = pool.get(connId);
  if (conn) {
    try { conn.end(); } catch(e) {}
    pool.delete(connId);
    sftpPool.delete(connId);
    configCache.delete(connId);
  }
}

/**
 * 获取 SFTP 子系统（带超时保护）
 * 使用池化机制复用 SFTP 会话
 */
function getSFTP(connId, conn) {
  const startTime = performance.now();
  
  // 检查是否已有可用的 SFTP 会话
  const cached = sftpPool.get(connId);
  if (cached && cached._sftp && !cached._closed) {
    perfLog(`getSFTP(${connId}) - reused existing session, time: ${(performance.now() - startTime).toFixed(2)}ms`);
    return Promise.resolve(cached);
  }

  // 创建新的 SFTP 会话并缓存
  return createNewSFTP(connId, conn);
}

/**
 * 强制创建新的 SFTP 会话（用于会话终止后的重建）
 */
function forceNewSFTP(connId, conn) {
  // 先标记旧会话为已关闭
  const old = sftpPool.get(connId);
  if (old) {
    old._closed = true;
    try { old.end(); } catch(e) {}
    sftpPool.delete(connId);
    perfLog(`forceNewSFTP(${connId}) - cleared stale session`);
  }
  return createNewSFTP(connId, conn).catch(err => {
    // SFTP 会话创建失败 → SSH 连接已损坏，同步清理连接池
    // 确保下一次 getConnection 会创建全新的 SSH 连接，避免"假活"连接被反复使用
    sftpPool.delete(connId);
    const existing = pool.get(connId);
    if (existing) {
      try { existing.end(); } catch(e) {}
      pool.delete(connId);
      configCache.delete(connId);
    }
    perfLog(`forceNewSFTP(${connId}) - failed: ${err.message}, pool cleaned`);
    throw err;
  });
}

/**
 * 创建新 SFTP 会话的内部实现
 */
function createNewSFTP(connId, conn) {
  const startTime = performance.now();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('SFTP 通道获取超时，请检查连接状态'));
    }, 15000);
    
    perfLog(`createNewSFTP(${connId}) - creating new session...`);
    
    conn.sftp((err, sftp) => {
      clearTimeout(timeout);
      if (err) {
        perfLog(`createNewSFTP(${connId}) - failed: ${err.message}`);
        return reject(err);
      }
      
      // 监听 SFTP 关闭事件，自动清理缓存
      sftp.on('end', () => {
        sftp._closed = true;
        sftpPool.delete(connId);
        perfLog(`createNewSFTP(${connId}) - session closed`);
      });
      
      sftp.on('error', () => {
        sftp._closed = true;
        sftpPool.delete(connId);
        perfLog(`createNewSFTP(${connId}) - session error`);
      });
      
      // 缓存 SFTP 会话
      sftpPool.set(connId, sftp);
      perfLog(`createNewSFTP(${connId}) - new session created, time: ${(performance.now() - startTime).toFixed(2)}ms`);
      resolve(sftp);
    });
  });
}

/**
 * 执行命令并返回结果
 */
function execCommand(conn, cmd) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      stream.on('data', d => { stdout += d; });
      stream.stderr.on('data', d => { stderr += d; });
      stream.on('close', (code) => {
        resolve({ stdout, stderr, code });
      });
    });
  });
}

module.exports = { getConnection, closeConnection, getSFTP, forceNewSFTP, execCommand, pool, sftpPool };

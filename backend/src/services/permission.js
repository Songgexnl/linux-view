const { getDB } = require('./db');

// 默认黑名单目录（系统敏感目录）
const DEFAULT_BLACKLIST = ['/proc', '/sys', '/dev', '/run', '/snap', '/boot'];

/**
 * 检查用户是否有权访问指定路径
 * @param {string} userId 用户 ID
 * @param {string} targetPath 目标路径
 * @returns {boolean}
 */
function checkPathPermission(userId, targetPath) {
  if (!targetPath) return false;

  // 防止路径穿越
  const normalized = normalizePath(targetPath);
  if (normalized.includes('..')) return false;

  const db = getDB();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return false;
  // admin 用户跳过路径限制（但保留黑名单检查）
  if (user.role !== 'admin') {
    // 路径沙箱：限制在 allowed_path 内（统一去掉尾部斜杠再做比较）
    const allowedPath = normalizePath(user.allowed_path || '/');
    if (allowedPath !== '/' && !normalized.startsWith(allowedPath)) {
      return false;
    }

    // homeOnly 模式：只允许访问 allowed_path 或 /home/username
    if (user.home_only) {
      const customBase = (user.allowed_path && user.allowed_path !== '/') ? normalizePath(user.allowed_path) : null;
      const homeBase = `/home/${user.username}`;
      const allowed = customBase || homeBase;
      if (!normalized.startsWith(allowed)) return false;
    }
  }

  // 黑名单检查（对所有用户生效）
  let blacklist = DEFAULT_BLACKLIST;
  try {
    const extra = JSON.parse(user.blacklist || '[]');
    blacklist = [...DEFAULT_BLACKLIST, ...extra];
  } catch (e) {}

  for (const blocked of blacklist) {
    // 统一去掉尾部斜杠再做精确匹配
    const normBlocked = blocked.replace(/\/$/, '');
    if (normalized === normBlocked) return false;
    // 防止 /run 误杀 /runc：用 / 分隔后比较第一段
    const normParts = normalized.split('/');
    const blockedParts = normBlocked.split('/');
    if (normParts.length >= blockedParts.length &&
        normParts.slice(0, blockedParts.length).join('/') === normBlocked) {
      return false;
    }
  }

  return true;
}

/**
 * 检查用户是否有权使用指定连接
 */
function checkConnectionPermission(userId, connectionId) {
  const db = getDB();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  
  // 诊断日志：admin 理论上不会走到这里，但如果出现 403 可看到关键信息
  if (!user) {
    console.error(`[Permission] 拒绝访问: 用户不存在 userId=${userId}, connId=${connectionId}`);
    return false;
  }
  if (user.role === 'admin') {
    return true;
  }

  // 非管理员：以下日志帮助排查普通用户的权限问题
  console.log(`[Permission] 非管理员用户: username=${user.username}, role=${user.role}, connId=${connectionId}`);
  try {
    const allowed = JSON.parse(user.allowed_connections || '[]');
    if (allowed.length === 0) {
      console.log(`[Permission] 放行: allowed_connections 未限制`);
      return true;
    }
    const permitted = allowed.includes(connectionId);
    if (!permitted) {
      console.warn(`[Permission] 拒绝: connId=${connectionId} 不在用户白名单中 (白名单: ${allowed.join(',')})`);
    }
    return permitted;
  } catch (e) {
    console.error(`[Permission] 解析 allowed_connections 失败: ${e.message}`);
    return false;
  }
}

/**
 * 标准化路径（确保以 / 开头，移除尾部斜杠）
 */
function normalizePath(p) {
  if (!p) return '/';
  let normalized = p.replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = '/' + normalized;
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

module.exports = { checkPathPermission, checkConnectionPermission, normalizePath };

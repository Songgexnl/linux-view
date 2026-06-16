/**
 * 授权验证服务
 * 
 * 功能：
 * 1. 根据硬件信息生成唯一的机器码（Machine ID）
 * 2. 使用 HMAC-SHA256 验证激活码的合法性
 * 3. 在数据库中记录激活状态
 * 
 * 工作原理：
 * - 机器码 = SHA256(主机名 + MAC地址 + CPU型号 + 内存大小)
 * - 激活码 = HMAC-SHA256(秘密密钥, 机器码) 的前20位，格式化为 XXXXX-XXXXX-XXXXX-XXXXX
 * - 开发者持有秘密密钥，可通过 CLI 工具为指定机器码生成激活码
 * - 应用在启动时检查是否已激活，未激活则进入激活流程
 */

const crypto = require('crypto');
const os = require('os');
const { getDB } = require('./db');

// ============================================================
//  ⚠️ 注意：这是激活码的签名密钥，请务必修改为你自己的密钥！
//  如果泄露，任何人都可以为任意机器码生成激活码。
//  建议使用：node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
//  来生成一个随机密钥，然后替换下面的字符串。
// ============================================================
const LICENSE_SECRET = 'd39425fdd80c03def325f38fc457720013f0be707bf716246a66c3c66ed29870'
// 'LX-VIEW-2024-SECRET-HMAC-KEY-REPLACE-ME';

/**
 * 生成本机唯一的机器码
 * 基于硬件信息（主机名、MAC 地址、CPU 型号、内存大小）生成 SHA256 哈希
 * 同一台机器在重装系统后机器码不变（只要硬件不变）
 */
function generateMachineId() {
  try {
    // 收集硬件信息
    const hostname = os.hostname();
    
    // 获取非虚拟网卡的 MAC 地址
    const interfaces = os.networkInterfaces();
    const macAddresses = Object.values(interfaces)
      .flat()
      .filter(iface => iface && !iface.internal && iface.mac !== '00:00:00:00:00:00')
      .map(iface => iface.mac)
      .sort()
      .join(',');

    // CPU 信息
    const cpuModel = os.cpus().length > 0 ? os.cpus()[0].model : '';
    const cpuCores = os.cpus().length;

    // 内存信息
    const totalMem = os.totalmem();

    // 构造唯一标识字符串
    const machineInfo = [
      hostname,
      macAddresses,
      cpuModel,
      cpuCores,
      totalMem
    ].join('|');

    // 生成 SHA256 哈希
    const hash = crypto.createHash('sha256').update(machineInfo).digest('hex');
    
    // 格式化为更易读的形式：XXXX-XXXX-XXXX-XXXX-XXXX
    const formattedId = hash.substring(0, 20).match(/.{4}/g).join('-').toUpperCase();
    
    return {
      machineId: hash,        // 完整的 SHA256 哈希，用于验证
      shortId: formattedId,   // 格式化后的短 ID，用于显示
    };
  } catch (err) {
    console.error('生成机器码失败:', err);
    // 降级：使用 fallback 信息
    const fallback = `${os.hostname()}-${os.platform()}-${os.arch()}`;
    const hash = crypto.createHash('sha256').update(fallback).digest('hex');
    return {
      machineId: hash,
      shortId: hash.substring(0, 20).match(/.{4}/g).join('-').toUpperCase(),
    };
  }
}

/**
 * 统一提取用于激活码生成的短机器码
 * 支持输入：
 *   - 完整 64 位哈希 → 取前 20 位
 *   - 短格式带横线（9A12-BDC0-6CED-9BBE-8C15）→ 去掉横线
 *   - 纯 20 位无格式 → 直接使用
 * @param {string} machineId
 * @returns {string} 20 位小写无分隔符的机器码
 */
function normalizeMachineId(machineId) {
  if (!machineId) return '';
  // 先去横线转小写
  let mid = machineId.replace(/[-/\s]/g, '').toLowerCase();
  // 如果超过 20 位，取前 20 位
  if (mid.length > 20) {
    mid = mid.substring(0, 20);
  }
  return mid;
}

/**
 * 生成激活码
 * 
 * @param {string} machineId - 机器码（完整哈希或短码均可）
 * @returns {string} 格式化的激活码：XXXXX-XXXXX-XXXXX-XXXXX
 */
function generateActivationCode(machineId) {
  // 统一使用 20 位短码进行签名
  const shortId = normalizeMachineId(machineId);
  const hmac = crypto.createHmac('sha256', LICENSE_SECRET);
  hmac.update(shortId);
  const hash = hmac.digest('hex');
  // 取前 20 位，格式化为 4 组每组 5 个字符
  return hash.substring(0, 20).match(/.{5}/g).join('-').toUpperCase();
}

/**
 * 验证激活码是否匹配
 * 
 * @param {string} machineId - 机器码
 * @param {string} code - 用户输入的激活码
 * @returns {boolean} 是否匹配
 */
function validateActivationCode(machineId, code) {
  if (!machineId || !code) return false;
  const expected = generateActivationCode(machineId);
  return code.toUpperCase().replace(/[\s-]/g, '') === expected.replace(/[\s-]/g, '');
}

/**
 * 检查当前是否已激活
 * 会验证数据库中记录的 machineId 是否与当前机器一致
 * 
 * @returns {{ activated: boolean, message: string }}
 */
function checkActivationStatus() {
  try {
    const db = getDB();
    const license = db.prepare('SELECT * FROM licenses LIMIT 1').get();
    
    if (!license) {
      return { activated: false, message: '未激活，请输入激活码' };
    }

    // 验证机器码是否匹配当前机器（使用 20 位短码比较）
    const { machineId } = generateMachineId();
    const currentShortId = normalizeMachineId(machineId);
    if (license.machine_id !== currentShortId) {
      return {
        activated: false,
        message: '授权与当前设备不匹配。检测到新的机器码，请联系开发者获取激活码。',
        machineChanged: true,
      };
    }

    return { activated: true, message: '已激活' };
  } catch (err) {
    console.error('检查激活状态失败:', err);
    return { activated: false, message: '授权检查失败: ' + err.message };
  }
}

/**
 * 执行激活
 * 验证激活码并写入数据库
 * 
 * @param {string} machineId - 机器码
 * @param {string} code - 用户输入的激活码
 * @returns {{ success: boolean, message: string }}
 */
function activate(machineId, code) {
  try {
    // 统一用 20 位短码作为机器标识
    const shortId = normalizeMachineId(machineId);
    // 去除激活码中的分隔符
    const cleanCode = code.replace(/[\s-]/g, '');

    if (!validateActivationCode(shortId, cleanCode)) {
      return { success: false, message: '激活码无效，请检查后重试' };
    }

    const db = getDB();

    // 判断当前是首次激活还是重新激活（机器变更）
    const existing = db.prepare('SELECT * FROM licenses LIMIT 1').get();

    if (existing) {
      // 重新激活：更新机器码
      db.prepare('UPDATE licenses SET machine_id = ?, activation_code = ?, activated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(shortId, code, existing.id);
    } else {
      // 首次激活：插入记录
      db.prepare('INSERT INTO licenses (machine_id, activation_code) VALUES (?, ?)')
        .run(shortId, code);
    }

    console.log('✅ 软件激活成功');
    return { success: true, message: '激活成功！' };
  } catch (err) {
    console.error('激活失败:', err);
    return { success: false, message: '激活失败: ' + err.message };
  }
}

/**
 * Express 中间件：检查激活状态
 * 用于保护需要激活才能访问的路由
 */
function requireActivation(_req, res, next) {
  const status = checkActivationStatus();
  if (!status.activated) {
    return res.status(403).json({
      error: 'LICENSE_REQUIRED',
      message: status.message,
    });
  }
  next();
}

module.exports = {
  generateMachineId,
  generateActivationCode,
  validateActivationCode,
  checkActivationStatus,
  activate,
  requireActivation,
};

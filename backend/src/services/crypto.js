const crypto = require('crypto');

// 从环境变量获取加密密钥，必须设置
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "8df15810a869007efc9e086fd6267cef541553eb62f3347af4d56ad49c4ed0bb";

if (!ENCRYPTION_KEY || ENCRYPTION_KEY.length < 32) {
  console.error('⚠️  安全警告: 请设置环境变量 ENCRYPTION_KEY (至少32字符) 用于加密敏感信息');
  console.error('   生成方式: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  console.error('   然后在 .env 文件中添加: ENCRYPTION_KEY=<生成的密钥>');
}

// 使用 SHA-256 从密钥派生 32 字节密钥
function getKey() {
  return crypto.createHash('sha256').update(ENCRYPTION_KEY || 'default-key-only-for-dev').digest();
}

// 加密（AES-256-GCM）
function encrypt(text) {
  if (!text) return null;
  const key = getKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // 格式: iv:authTag:encrypted (base64)
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

// 解密
function decrypt(encrypted) {
  if (!encrypted) return null;
  
  // 兼容旧数据（未加密的明文）
  if (!encrypted.includes(':')) {
    // 可能是旧明文数据，直接返回
    // 检查是否是 base64 编码的加密数据（新格式用 base64，不含冒号）
    // 实际上新格式是 base64，可能包含 : 也可能不包含
    // 为了安全，我们尝试解密，如果失败则返回原文
    try {
      return attemptDecrypt(encrypted);
    } catch (e) {
      // 解密失败，假设是明文
      return encrypted;
    }
  }
  
  return attemptDecrypt(encrypted);
}

function attemptDecrypt(encrypted) {
  const key = getKey();
  const buf = Buffer.from(encrypted, 'base64');
  const iv = buf.slice(0, 16);
  const authTag = buf.slice(16, 32);
  const encryptedText = buf.slice(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);
  return decrypted.toString('utf8');
}

// 加密连接配置中的敏感字段
function encryptConnection(conn) {
  if (!conn) return conn;
  return {
    ...conn,
    password: conn.password ? encrypt(conn.password) : null,
    private_key: conn.private_key ? encrypt(conn.private_key) : null,
    passphrase: conn.passphrase ? encrypt(conn.passphrase) : null,
  };
}

// 解密连接配置中的敏感字段
function decryptConnection(conn) {
  if (!conn) return conn;
  return {
    ...conn,
    password: conn.password ? decrypt(conn.password) : null,
    private_key: conn.private_key ? decrypt(conn.private_key) : null,
    passphrase: conn.passphrase ? decrypt(conn.passphrase) : null,
  };
}

module.exports = {
  encrypt,
  decrypt,
  encryptConnection,
  decryptConnection,
};

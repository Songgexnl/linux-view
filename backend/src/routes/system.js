const router = require('express').Router();
const { getDB } = require('../services/db');
const { getConnection } = require('../services/ssh');
const { checkConnectionPermission } = require('../services/permission');
const { decrypt } = require('../services/crypto');

// 获取连接配置（自动解密敏感字段）
function getConnConfig(connId) {
  const db = getDB();
  const config = db.prepare('SELECT * FROM connections WHERE id = ?').get(connId);
  if (!config) return null;
  // 解密敏感字段
  config.password = config.password ? decrypt(config.password) : null;
  config.private_key = config.private_key ? decrypt(config.private_key) : null;
  config.passphrase = config.passphrase ? decrypt(config.passphrase) : null;
  return config;
}

// 获取系统资源统计
router.get('/stats', async (req, res) => {
  const { connId } = req.query;
  if (!connId) return res.status(400).json({ error: '缺少连接 ID' });

  if (!checkConnectionPermission(req.user.id, connId)) {
    return res.status(403).json({ error: '无权访问此连接' });
  }

  const config = getConnConfig(connId);
  if (!config) return res.status(404).json({ error: '连接不存在' });

  try {
    const conn = await getConnection(connId, config);
    
    // 并行获取各项数据
    const [cpuInfo, memInfo, diskInfo, netInfo, processList, loadInfo, uptimeInfo, osInfo, allDisks] = await Promise.all([
      getCpuInfo(conn),
      getMemInfo(conn),
      getDiskInfo(conn),
      getNetInfo(conn),
      getProcessList(conn),
      getLoadAvg(conn),
      getUptime(conn),
      getOSInfo(conn),
      getAllDisks(conn),
    ]);

    res.json({
      cpu: cpuInfo,
      memory: memInfo,
      disk: diskInfo,
      disks: allDisks,
      network: netInfo,
      processes: processList,
      load: loadInfo,
      uptime: uptimeInfo,
      os: osInfo,
      timestamp: Date.now(),
    });
  } catch (err) {
    console.error('[System] 获取统计失败:', err.message);
    res.status(500).json({ error: '获取系统统计失败: ' + err.message });
  }
});

// 获取 CPU 信息
async function getCpuInfo(conn) {
  return new Promise((resolve) => {
    conn.exec('top -bn1 | grep "Cpu(s)" | awk \'{print $2, $4, $5}\' || mpstat 1 1 | tail -1', (err, stream) => {
      if (err) return resolve({ usage: 0, user: 0, system: 0, idle: 100 });

      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        // 解析 top 输出
        const match = output.match(/(\d+\.?\d*)\s*%?\s*(user|us)/i);
        if (match) {
          const user = parseFloat(match[1]);
          resolve({ usage: user, user, system: 0, idle: 100 - user });
        } else {
          resolve({ usage: 0, user: 0, system: 0, idle: 100 });
        }
      });
    });
  });
}

// 获取内存信息
async function getMemInfo(conn) {
  return new Promise((resolve) => {
    conn.exec('free -m | grep Mem', (err, stream) => {
      if (err) return resolve({ total: 0, used: 0, free: 0, usage: 0 });

      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const parts = output.trim().split(/\s+/);
        if (parts.length >= 3) {
          const total = parseInt(parts[1]);
          const used = parseInt(parts[2]);
          const free = parseInt(parts[3]) || total - used;
          resolve({
            total,
            used,
            free,
            usage: total > 0 ? Math.round(used / total * 100) : 0,
          });
        } else {
          resolve({ total: 0, used: 0, free: 0, usage: 0 });
        }
      });
    });
  });
}

// 获取磁盘信息
async function getDiskInfo(conn) {
  return new Promise((resolve) => {
    conn.exec('df -h / | tail -1', (err, stream) => {
      if (err) return resolve({ total: '0G', used: '0G', free: '0G', usage: 0 });

      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const parts = output.trim().split(/\s+/);
        if (parts.length >= 5) {
          const total = parts[1];
          const used = parts[2];
          const free = parts[3];
          const usage = parseInt(parts[4]) || 0;
          resolve({ total, used, free, usage });
        } else {
          resolve({ total: '0G', used: '0G', free: '0G', usage: 0 });
        }
      });
    });
  });
}

// 获取网络信息
async function getNetInfo(conn) {
  return new Promise((resolve) => {
    conn.exec('cat /proc/net/dev | grep -v "lo:" | tail -1', (err, stream) => {
      if (err) return resolve({ rx: 0, tx: 0 });

      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const parts = output.trim().split(/\s+/);
        if (parts.length >= 10) {
          const rx = parseInt(parts[2]) || 0; // 接收字节数
          const tx = parseInt(parts[10]) || 0; // 发送字节数
          resolve({ rx, tx });
        } else {
          resolve({ rx: 0, tx: 0 });
        }
      });
    });
  });
}

// 获取进程列表
async function getProcessList(conn) {
  return new Promise((resolve) => {
    conn.exec('ps aux --sort=-%cpu | head -11 | tail -10', (err, stream) => {
      if (err) return resolve([]);

      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const lines = output.trim().split('\n');
        const processes = lines.map(line => {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 11) {
            return {
              user: parts[0],
              pid: parts[1],
              cpu: parseFloat(parts[2]),
              mem: parseFloat(parts[3]),
              command: parts.slice(10).join(' '),
            };
          }
          return null;
        }).filter(p => p !== null);
        
        resolve(processes);
      });
    });
  });
}

// 获取系统负载
async function getLoadAvg(conn) {
  return new Promise((resolve) => {
    conn.exec('cat /proc/loadavg', (err, stream) => {
      if (err) return resolve({ load1: 0, load5: 0, load15: 0 });
      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const parts = output.trim().split(/\s+/);
        if (parts.length >= 3) {
          resolve({ load1: parseFloat(parts[0]), load5: parseFloat(parts[1]), load15: parseFloat(parts[2]) });
        } else {
          resolve({ load1: 0, load5: 0, load15: 0 });
        }
      });
    });
  });
}

// 获取系统运行时间
async function getUptime(conn) {
  return new Promise((resolve) => {
    conn.exec('cat /proc/uptime', (err, stream) => {
      if (err) return resolve({ seconds: 0, days: 0, hours: 0, minutes: 0 });
      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const parts = output.trim().split(/\s+/);
        if (parts.length >= 1) {
          const seconds = Math.floor(parseFloat(parts[0]));
          const days = Math.floor(seconds / 86400);
          const hours = Math.floor((seconds % 86400) / 3600);
          const minutes = Math.floor((seconds % 3600) / 60);
          resolve({ seconds, days, hours, minutes, text: `${days}天 ${hours}小时 ${minutes}分钟` });
        } else {
          resolve({ seconds: 0, days: 0, hours: 0, minutes: 0, text: '未知' });
        }
      });
    });
  });
}

// 获取操作系统信息
async function getOSInfo(conn) {
  return new Promise((resolve) => {
    conn.exec('cat /etc/os-release 2>/dev/null | head -5 | grep "^PRETTY_NAME=\"" || cat /etc/redhat-release 2>/dev/null || uname -srm', (err, stream) => {
      if (err) return resolve({ name: '未知', kernel: '' });
      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const lines = output.trim().split('\n');
        let name = output.trim().replace(/^PRETTY_NAME="(.+)"$/, '$1').replace(/^"(.+)"$/, '$1');
        resolve({ name: name || '未知', kernel: '' });
      });
    });
  });
}

// 获取所有挂载点磁盘信息
async function getAllDisks(conn) {
  return new Promise((resolve) => {
    conn.exec("df -h | grep '^/' | awk '{print $1, $2, $3, $4, $5, $6}'", (err, stream) => {
      if (err) return resolve([]);
      let output = '';
      stream.on('data', (data) => { output += data.toString(); });
      stream.on('close', () => {
        const lines = output.trim().split('\n').filter(Boolean);
        const disks = lines.map(line => {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 6) {
            return {
              filesystem: parts[0],
              total: parts[1],
              used: parts[2],
              free: parts[3],
              usage: parseInt(parts[4]) || 0,
              mount: parts.slice(5).join(' '),
            };
          }
          return null;
        }).filter(d => d !== null);
        resolve(disks);
      });
    });
  });
}

module.exports = router;

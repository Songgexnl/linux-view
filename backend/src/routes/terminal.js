const WebSocket = require('ws');
const { getConnection } = require('../services/ssh');
const { getDB } = require('../services/db');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/auth');
const { checkConnectionPermission } = require('../services/permission');
const { decryptConnection } = require('../services/crypto');

function setupTerminal(wss) {
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    const connId = url.searchParams.get('connId');
    const token = url.searchParams.get('token');

    // 验证 JWT
    if (!token) {
      ws.send(JSON.stringify({ type: 'error', message: '未授权' }));
      return ws.close();
    }

    let user;
    try {
      user = jwt.verify(token, JWT_SECRET);
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', message: 'Token 无效' }));
      return ws.close();
    }

    if (!connId) {
      ws.send(JSON.stringify({ type: 'error', message: '缺少连接 ID' }));
      return ws.close();
    }

    const db = getDB();
    const config = db.prepare('SELECT * FROM connections WHERE id = ?').get(connId);
    if (!config) {
      ws.send(JSON.stringify({ type: 'error', message: '连接配置不存在' }));
      return ws.close();
    }

    // 解密敏感字段
    const decryptedConfig = decryptConnection(config);

    // 检查连接权限
    if (!checkConnectionPermission(user.id, connId)) {
      ws.send(JSON.stringify({ type: 'error', message: '无权访问此连接' }));
      return ws.close();
    }

    // 获取用户信息（用于路径限制提示）
    const dbUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    let sshStream = null;
    
    // ===== WebSocket 心跳检测 =====
    let heartbeatTimer = null;
    let pongTimeout = null;
    
    // 发送心跳 ping
    function sendHeartbeat() {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
          // 等待 pong 响应，超时则关闭连接
          pongTimeout = setTimeout(() => {
            console.log(`[Terminal] 心跳超时，关闭连接 (connId=${connId})`);
            ws.terminate();
          }, 10000); // 10秒超时
        } catch (e) {
          console.error(`[Terminal] 发送心跳失败:`, e.message);
        }
      }
    }
    
    // 收到 pong 响应
    ws.on('pong', () => {
      if (pongTimeout) {
        clearTimeout(pongTimeout);
        pongTimeout = null;
      }
    });
    
    // 启动心跳（每30秒一次）
    heartbeatTimer = setInterval(sendHeartbeat, 30000);
    
    // 连接关闭时清理心跳定时器
    ws.on('close', () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (pongTimeout) {
        clearTimeout(pongTimeout);
        pongTimeout = null;
      }
      if (sshStream) sshStream.close();
    });

    getConnection(connId, decryptedConfig).then(conn => {
      conn.shell(
        { term: 'xterm-256color', cols: 120, rows: 30 },
        (err, stream) => {
          if (err) {
            ws.send(JSON.stringify({ type: 'error', message: 'Shell 启动失败: ' + err.message }));
            return ws.close();
          }

          sshStream = stream;
          ws.send(JSON.stringify({ type: 'connected', message: '终端已连接' }));

          // 非 admin 用户自动 cd 到允许的起始目录
          if (dbUser && dbUser.role !== 'admin') {
            let targetPath = null;
            if (dbUser.allowed_path && dbUser.allowed_path !== '/') {
              targetPath = dbUser.allowed_path;
            } else if (dbUser.home_only) {
              // targetPath = `/home/${dbUser.username}`;
              targetPath = `/home/`;

            }
            if (targetPath) {
              setTimeout(() => {
                if (sshStream) {
                  sshStream.write(`cd ${targetPath}\n`);
                  sshStream.write(`clear\n`);
                }
              }, 800);
              ws.send(JSON.stringify({ type: 'warning', message: `路径限制已生效，当前限制目录：${targetPath}（终端为原生 Shell，请遵守服务器权限规范）` }));
            }
          }

          // 后端 → 前端
          stream.on('data', data => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(data);
            }
          });

          stream.stderr.on('data', data => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(data);
            }
          });

          stream.on('close', () => {
            if (ws.readyState === WebSocket.OPEN) ws.close();
          });

          // 前端 → 后端
          ws.on('message', data => {
            try {
              // 尝试解析 JSON（resize 指令）
              const msg = JSON.parse(data.toString());
              if (msg.type === 'resize' && sshStream) {
                sshStream.setWindow(msg.rows, msg.cols, 0, 0);
              }
            } catch (e) {
              // 普通字符输入
              if (sshStream) sshStream.write(data);
            }
          });

          ws.on('close', () => {
            if (sshStream) sshStream.close();
          });

          ws.on('error', () => {
            if (sshStream) sshStream.close();
          });
        }
      );
    }).catch(err => {
      ws.send(JSON.stringify({ type: 'error', message: 'SSH 连接失败: ' + err.message }));
      ws.close();
    });
  });
}

module.exports = setupTerminal;

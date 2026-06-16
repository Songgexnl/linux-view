const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const morgan = require('morgan');
const compression = require('compression');
const path = require('path');

const authRoutes = require('./routes/auth');
const activationRoutes = require('./routes/activation');
const filesRoutes = require('./routes/files');
const scriptsRoutes = require('./routes/scripts');
const connectionsRoutes = require('./routes/connections');
const usersRoutes = require('./routes/users');
const auditRoutes = require('./routes/audit');
const systemRoutes = require('./routes/system');
const setupTerminal = require('./routes/terminal');
const { initDB } = require('./services/db');
const { authenticate } = require('./middleware/auth');
const { requireActivation } = require('./services/license');

const app = express();
const server = http.createServer(app);

// WebSocket 终端
const wss = new WebSocket.Server({ server, path: '/ws/terminal' });
setupTerminal(wss);

// 中间件
app.use(cors({ origin: '*', credentials: true }));
app.use(morgan('dev'));
app.use(compression()); // HTTP 响应压缩（匹配 FinalShell 标准）
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));

// 静态文件（前端构建产物）
app.use(express.static(path.join(__dirname, '../../frontend/dist')));

// 激活相关路由（不需要认证）
app.use('/api/activation', activationRoutes);

// 激活检查中间件
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path.startsWith('/auth/') || req.path.startsWith('/activation/')) {
    return next();
  }
  requireActivation(req, res, next);
});

// API 路由
app.use('/api/auth', authRoutes);
app.use('/api/files', authenticate, filesRoutes);
app.use('/api/scripts', authenticate, scriptsRoutes);
app.use('/api/connections', authenticate, connectionsRoutes);
app.use('/api/users', authenticate, usersRoutes);
app.use('/api/audit', authenticate, auditRoutes);
app.use('/api/system', authenticate, systemRoutes);

// 健康检查
app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date() }));

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../../frontend/dist/index.html'));
});

// 错误处理
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: err.message || '服务器内部错误' });
});

const PORT = process.env.PORT || 3000;

// 初始化数据库后启动
initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`\n✅ LinuxView 后端启动成功`);
    console.log(`   HTTP:  http://localhost:${PORT}`);
    console.log(`   WS:    ws://localhost:${PORT}/ws/terminal\n`);
  });
}).catch(err => {
  console.error('数据库初始化失败:', err);
  process.exit(1);
});

module.exports = { app, server };

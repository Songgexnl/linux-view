// ⚠️ 必须最先加载 .env，确保后续模块能读取到环境变量
const path = require('path');
const fs = require('fs');
(function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let value = trimmed.slice(eqIdx + 1).trim();
      // 去掉引号包裹
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (key && !process.env[key]) {
        process.env[key] = value;
      }
    }
    console.log('✅ 已加载 .env 配置文件');
  }
})();

const { app, BrowserWindow, ipcMain, Menu, Tray, dialog } = require('electron');
const http = require('http');
const WebSocket = require('ws');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const { autoUpdater } = require('electron-updater');

// 导入后端路由和服务
const authRoutes = require('./backend/src/routes/auth');
const activationRoutes = require('./backend/src/routes/activation');
const filesRoutes = require('./backend/src/routes/files');
const scriptsRoutes = require('./backend/src/routes/scripts');
const connectionsRoutes = require('./backend/src/routes/connections');
const { initDefaultConnection } = require('./backend/src/routes/connections');
const usersRoutes = require('./backend/src/routes/users');
const systemRoutes = require('./backend/src/routes/system');
const auditRoutes = require('./backend/src/routes/audit');
const setupTerminal = require('./backend/src/routes/terminal');
const { initDB } = require('./backend/src/services/db');
const { authenticate } = require('./backend/src/middleware/auth');
const { requireActivation } = require('./backend/src/services/license');

let mainWindow = null;
let tray = null;
let server = null;
let wss = null;
let updateAvailable = false;
let updateDownloaded = false;
let updateEnabled = false;

// 配置自动更新
autoUpdater.autoDownload = false; // 手动控制下载
autoUpdater.autoInstallOnAppQuit = true; // 退出时自动安装

// 尝试从外部配置文件加载更新服务器地址（优先级高于 package.json）
function loadUpdateConfig() {
  const configPath = path.join(__dirname, 'update-config.json');
  
  if (!fs.existsSync(configPath)) return null;
  
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    if (!config.updateServer || !config.updateServer.url) return null;
    return config;
  } catch (error) {
    console.error('❌ 读取更新配置失败:', error.message);
    return null;
  }
}

// 创建后端服务器
function createServer() {
  return new Promise((resolve, reject) => {
    const app = express();
    server = http.createServer(app);

    // WebSocket 终端
    wss = new WebSocket.Server({ server, path: '/ws/terminal' });
    setupTerminal(wss);

    // 中间件
    app.use(cors({ origin: '*', credentials: true }));
    app.use(morgan('dev'));
    app.use(express.json({ limit: '50mb' }));
    app.use(express.urlencoded({ extended: true }));

    // 静态文件（前端构建产物）
    const frontendPath = path.join(__dirname, 'frontend-dist');
    app.use(express.static(frontendPath));

    // 激活相关路由（不需要认证，用于激活/查询激活状态）
    app.use('/api/activation', activationRoutes);

    // 激活检查中间件：保护需要激活才能访问的 API
    app.use('/api', (req, res, next) => {
      // 跳过公开端点（健康检查、认证、激活）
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
    app.use('/api/system', authenticate, systemRoutes);
    app.use('/api/audit', authenticate, auditRoutes);

    // 健康检查
    app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date() }));

    // SPA fallback
    app.get('*', (req, res) => {
      res.sendFile(path.join(frontendPath, 'index.html'));
    });

    // 错误处理
    app.use((err, req, res, next) => {
      console.error(err.stack);
      res.status(500).json({ error: err.message || '服务器内部错误' });
    });

    const PORT = 3000;

    // 初始化数据库后启动
    initDB().then(() => {
      // ===== 在此处补充默认连接数据 =====
      initDefaultConnection({
        name: '200',
        host: '192.168.1.200',
        port: 22,
        username: 'root',
        auth_type: 'password',
        password: 'HDKJ2018200..',
      });

      server.listen(PORT, '127.0.0.1', () => {
        console.log(`✅ LinuxView 后端启动成功 - 端口: ${PORT}`);
        resolve(PORT);
      });
    }).catch(err => {
      console.error('数据库初始化失败:', err);
      reject(err);
    });
  });
}

// 创建浏览器窗口
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  // 隐藏菜单栏
  Menu.setApplicationMenu(null);

  // 加载应用
  const url = `http://127.0.0.1:3000`;
  mainWindow.loadURL(url);

  // 开发时可以打开开发者工具
  // mainWindow.webContents.openDevTools();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 创建系统托盘
function createTray() {
  const fs = require('fs');
  // 打包后资源在 process.resourcesPath/assets（dev 模式在 __dirname/assets）
  const candidates = [
    path.join(process.resourcesPath || '', 'assets', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.png'),
    path.join(process.resourcesPath || '', 'assets', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.png')
  ];
  // Windows 托盘优先 ICO；PNG 仅作兜底
  const iconPath = candidates.find(p => p && fs.existsSync(p));

  if (!iconPath) {
    console.warn('⚠️  托盘图标不存在，跳过托盘创建');
    if (mainWindow) {
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '托盘图标缺失',
        message: '未找到托盘图标文件 assets/icon.ico',
        detail: '应用将继续运行，但系统托盘中将没有 LinuxView 图标。'
      });
    }
    return;
  }

  try {
    // 显式用 nativeImage 装载，避免 Windows 下直接传 png 路径导致 Tray 创建失败
    const { nativeImage } = require('electron');
    const trayImage = nativeImage.createFromPath(iconPath);
    if (trayImage.isEmpty()) {
      throw new Error('图标加载为空（路径：' + iconPath + '）');
    }
    tray = new Tray(trayImage);

    // 基础菜单项
    const menuTemplate = [
      {
        label: '打开 LinuxView',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        }
      }
    ];

    // 如果更新功能已启用，添加更新相关菜单
    if (updateEnabled) {
      menuTemplate.push({
        label: updateAvailable ? '下载更新' : (updateDownloaded ? '安装更新' : '检查更新'),
        click: () => {
          if (updateDownloaded) {
            // 询问用户是否安装
            dialog.showMessageBox({
              type: 'info',
              title: '更新就绪',
              message: '更新已下载完成，是否现在重启安装？',
              detail: '安装过程中会自动保留您的数据',
              buttons: ['是', '否'],
              defaultId: 0
            }).then(result => {
              if (result.response === 0) {
                if (server) server.close();
                autoUpdater.quitAndInstall();
              }
            });
          } else if (updateAvailable && !updateDownloaded) {
            autoUpdater.downloadUpdate();
          } else {
            checkForUpdates();
          }
        }
      });
    }

    // 添加退出菜单
    menuTemplate.push({
      label: '退出',
      click: () => {
        app.quit();
      }
    });

    const contextMenu = Menu.buildFromTemplate(menuTemplate);

    tray.setToolTip('LinuxView');
    tray.setContextMenu(contextMenu);

    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
  } catch (error) {
    console.warn('⚠️  创建托盘失败:', error.message);
    if (mainWindow) {
      dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: '托盘创建失败',
        message: '系统托盘创建失败',
        detail: '原因：' + error.message + '\n\n请检查是否被安全软件拦截，或重启应用重试。'
      });
    }
  }
}

// 检查更新
function checkForUpdates() {
  if (!updateEnabled) {
    console.log('⚠️  更新功能未启用');
    return;
  }
  
  console.log('🔍 检查更新...');
  autoUpdater.checkForUpdates();
}

// 更新事件处理
function setupAutoUpdater() {
  // 1. 先尝试从外部配置文件加载更新服务器
  const config = loadUpdateConfig();
  
  if (config && config.updateServer && config.updateServer.url) {
    // 有外部配置，优先使用（覆盖 package.json 中的配置）
    updateEnabled = true;
    
    if (config.updateServer.provider === 'github') {
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: config.updateServer.owner,
        repo: config.updateServer.repo
      });
    } else {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: config.updateServer.url
      });
    }
    
    if (config.autoDownload !== undefined) {
      autoUpdater.autoDownload = config.autoDownload;
    }
    
    console.log('✅ 加载外部更新配置:', config.updateServer.url);
  } else {
    // 没有外部配置，使用 package.json 中的 publish 配置
    // electron-updater 会自动读取构建时内置的 publish 配置
    console.log('ℹ️  使用 package.json 中的内置更新配置');
    updateEnabled = true;
  }
  
  if (!updateEnabled) {
    console.log('⚠️  更新功能未启用');
    return;
  }
  
  // 检查更新错误（包含网络错误）
  autoUpdater.on('error', (error) => {
    console.error('❌ 更新检查失败:', error ? error.message || error : '未知错误');
    updateAvailable = false;
    
    // 用对话框提示用户
    if (mainWindow) {
      mainWindow.webContents.send('update-error', error ? error.message : '未知错误');
    }
  });

  // 发现可用更新
  autoUpdater.on('update-available', (info) => {
    console.log('✨ 发现新版本:', info.version);
    updateAvailable = true;
    
    if (mainWindow) {
      mainWindow.webContents.send('update-available', info);
    }
    
    // 询问用户是否下载
    dialog.showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `发现新版本 v${info.version}，是否现在下载更新？`,
      detail: '当前版本: v' + app.getVersion() + '\n最新版本: v' + info.version,
      buttons: ['下载', '稍后'],
      defaultId: 0
    }).then(result => {
      if (result.response === 0) {
        autoUpdater.downloadUpdate();
      }
    });
  });

  // 没有可用更新
  autoUpdater.on('update-not-available', (info) => {
    console.log('✅ 当前已是最新版本 v' + app.getVersion());
    updateAvailable = false;
    
    if (mainWindow) {
      mainWindow.webContents.send('update-not-available', info);
    }
    
    // 告知用户当前版本已是最新
    if (info && info.version) {
      dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: `当前已是最新版本 v${app.getVersion()}`,
        buttons: ['确定']
      });
    }
  });

  // 下载进度
  autoUpdater.on('download-progress', (progressObj) => {
    if (mainWindow) {
      mainWindow.webContents.send('download-progress', progressObj);
    }
  });

  // 下载完成
  autoUpdater.on('update-downloaded', (info) => {
    console.log('✅ 更新已下载:', info.version);
    updateDownloaded = true;
    
    if (mainWindow) {
      mainWindow.webContents.send('update-downloaded', info);
    }
    
    // 询问用户是否安装
    dialog.showMessageBox({
      type: 'info',
      title: '更新就绪',
      message: `版本 v${info.version} 已下载完成，是否现在重启安装？`,
      detail: '安装过程中会自动保留您的数据，请放心更新',
      buttons: ['现在重启', '稍后'],
      defaultId: 0
    }).then(result => {
      if (result.response === 0) {
        if (server) server.close();
        autoUpdater.quitAndInstall();
      }
    });
  });
  
  console.log('✅ 自动更新已配置');
}

// 应用就绪后初始化
app.whenReady().then(async () => {
  try {
    // 设置自动更新
    setupAutoUpdater();
    
    // 创建后端服务器
    const port = await createServer();
    console.log(`后端服务已启动在端口: ${port}`);
    
    // 创建浏览器窗口
    createWindow();
    
    // 创建系统托盘
    createTray();
    
    // 启动后检查更新（延迟 3 秒，避免影响启动速度）
    setTimeout(() => {
      checkForUpdates();
    }, 3000);
    
  } catch (error) {
    console.error('启动失败:', error);
    app.quit();
  }
});

// 所有窗口关闭时（除了 macOS）
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// 应用激活时（macOS）
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// 应用退出前清理
app.on('before-quit', () => {
  if (server) {
    server.close();
  }
  if (wss) {
    wss.close();
  }
});

// IPC 通信处理
ipcMain.handle('app-version', () => {
  return app.getVersion();
});

ipcMain.handle('app-quit', () => {
  app.quit();
});

// 手动检查更新
ipcMain.handle('check-for-updates', () => {
  checkForUpdates();
});

// 开始下载更新
ipcMain.handle('download-update', () => {
  if (updateAvailable) {
    autoUpdater.downloadUpdate();
  }
});

// 安装更新
ipcMain.handle('install-update', () => {
  if (updateDownloaded) {
    autoUpdater.quitAndInstall();
  }
});

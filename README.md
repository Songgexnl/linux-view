# LinuxView Desktop - Electron 桌面应用

LinuxView 的 Electron 桌面应用版本，无需浏览器即可使用。

## 功能特性

- 🚀 **开箱即用** - 无需安装 Node.js 或配置服务器
- 🔒 **本地运行** - 所有数据存储在本地，更安全
- 📦 **单文件分发** - 可打包为独立的 EXE 安装包
- 🖥️ **原生体验** - 系统托盘、原生窗口等桌面特性

## 开发模式运行

### 安装依赖

```bash
cd desktop
npm install
```

### 启动应用

```bash
npm start
```

## 打包分发

### 构建前端

确保前端代码已构建：

```bash
cd ../frontend
npm run build
```

然后将构建产物复制到 `frontend-dist` 目录（如果还没有的话）。

### 打包为可执行文件

```bash
npm run dist
```

打包后的文件将位于 `dist/` 目录下。

## 默认账号

- 用户名：`admin`
- 密码：`admin123`

## 技术架构

```
desktop/
├── main.js              # Electron 主进程
├── preload.js           # 预加载脚本
├── package.json         # 项目配置
├── backend/             # 后端代码（复制自原 backend/）
├── frontend-dist/       # 前端构建产物
└── assets/              # 图标等资源
```

## 工作原理

1. Electron 主进程启动 Express 后端服务器（端口 3000）
2. 创建浏览器窗口加载 `http://127.0.0.1:3000`
3. 后端提供 API 服务和 WebSocket 终端
4. 前端通过 localhost 与后端通信

## 注意事项

- 首次运行需要初始化数据库（自动完成）
- 后端使用 better-sqlite3，在 Electron 环境中需要重新编译原生模块
- 使用 `npm run postinstall` 自动编译原生依赖

## License

MIT

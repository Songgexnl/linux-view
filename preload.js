const { contextBridge, ipcRenderer } = require('electron');

// 暴露受保护的 API 到渲染进程
contextBridge.exposeInMainWorld('electronAPI', {
  // 获取应用版本
  getVersion: () => ipcRenderer.invoke('app-version'),
  
  // 退出应用
  quit: () => ipcRenderer.invoke('app-quit'),
  
  // 最小化窗口
  minimize: () => ipcRenderer.send('window-minimize'),
  
  // 最大化/还原窗口
  maximize: () => ipcRenderer.send('window-maximize'),
  
  // 关闭窗口
  close: () => ipcRenderer.send('window-close'),
  
  // 检查更新
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  
  // 下载更新
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  
  // 安装更新
  installUpdate: () => ipcRenderer.invoke('install-update'),
  
  // 监听更新事件
  onUpdateAvailable: (callback) => {
    ipcRenderer.on('update-available', (event, info) => callback(info));
  },
  
  onUpdateNotAvailable: (callback) => {
    ipcRenderer.on('update-not-available', (event, info) => callback(info));
  },
  
  onDownloadProgress: (callback) => {
    ipcRenderer.on('download-progress', (event, progressObj) => callback(progressObj));
  },
  
  onUpdateDownloaded: (callback) => {
    ipcRenderer.on('update-downloaded', (event, info) => callback(info));
  },
  
  onUpdateError: (callback) => {
    ipcRenderer.on('update-error', (event, error) => callback(error));
  }
});

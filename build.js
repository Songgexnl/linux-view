const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('🚀 LinuxView Desktop - 构建脚本\n');

// 步骤 1: 构建前端
console.log('📦 [1/4] 构建前端...');
try {
  execSync('cd ../frontend && npm run build', { stdio: 'inherit' });
  console.log('✅ 前端构建完成\n');
} catch (error) {
  console.error('❌ 前端构建失败');
  process.exit(1);
}

// 步骤 2: 复制前端构建产物
console.log('📋 [2/4] 复制前端构建产物...');
const srcDir = path.join(__dirname, '../frontend/dist');
const destDir = path.join(__dirname, 'frontend-dist');

// 删除旧的 frontend-dist 目录
if (fs.existsSync(destDir)) {
  fs.rmSync(destDir, { recursive: true, force: true });
}

// 复制新构建的产物
fs.cpSync(srcDir, destDir, { recursive: true });
console.log('✅ 前端构建产物已复制到 frontend-dist/\n');

// 步骤 3: 安装依赖
console.log('📥 [3/4] 安装 Electron 应用依赖...');
try {
  execSync('npm install', { stdio: 'inherit', cwd: __dirname });
  console.log('✅ 依赖安装完成\n');
} catch (error) {
  console.error('❌ 依赖安装失败');
  process.exit(1);
}

// 步骤 4: 编译原生模块（针对 Electron）
console.log('🔧 [4/4] 编译原生模块（better-sqlite3 等）...');
try {
  execSync('npm run postinstall', { stdio: 'inherit', cwd: __dirname });
  console.log('✅ 原生模块编译完成\n');
} catch (error) {
  console.warn('⚠️  原生模块编译失败，尝试继续...');
}

console.log('🎉 构建完成！\n');
console.log('运行以下命令启动应用：');
console.log('  cd desktop');
console.log('  npm start\n');

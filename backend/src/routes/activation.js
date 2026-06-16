/**
 * 激活/授权相关 API 路由
 * 这些路由不需要 JWT 认证，因为在激活之前用户无法登录
 */
const router = require('express').Router();
const {
  generateMachineId,
  checkActivationStatus,
  activate,
} = require('../services/license');

// 获取激活状态和机器码
router.get('/status', (req, res) => {
  const status = checkActivationStatus();
  const { machineId, shortId } = generateMachineId();
  
  res.json({
    activated: status.activated,
    message: status.message,
    machineId: shortId || machineId.substring(0, 20).match(/.{4}/g).join('-').toUpperCase(),
    fullMachineId: machineId,
    machineChanged: status.machineChanged || false,
  });
});

// 执行激活
router.post('/activate', (req, res) => {
  const { machineId, code } = req.body;
  
  if (!machineId || !code) {
    return res.status(400).json({ error: '缺少机器码或激活码' });
  }

  const result = activate(machineId, code);
  
  if (result.success) {
    res.json({ success: true, message: '激活成功！' });
  } else {
    res.status(400).json({ success: false, error: result.message });
  }
});

module.exports = router;

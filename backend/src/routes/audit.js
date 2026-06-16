const router = require('express').Router();
const { getDB } = require('../services/db');
const { requireAdmin } = require('../middleware/auth');
const { logAction, getLogs, ACTIONS } = require('../services/audit');

// 获取审计日志（管理员）
router.get('/', requireAdmin, (req, res) => {
  const { userId, action, keyword, startTime, endTime, page, pageSize } = req.query;
  
  try {
    const result = getLogs({
      userId: userId || undefined,
      action: action || undefined,
      keyword: keyword || undefined,
      startTime: startTime || undefined,
      endTime: endTime || undefined,
      page: page ? parseInt(page) : 1,
      pageSize: pageSize ? parseInt(pageSize) : 20,
    });
    
    res.json(result);
  } catch (err) {
    console.error('[Audit] 查询日志失败:', err.message);
    res.status(500).json({ error: '查询日志失败: ' + err.message });
  }
});

// 获取操作类型列表（用于前端筛选）
router.get('/actions', requireAdmin, (req, res) => {
  const actionList = Object.entries(ACTIONS).map(([key, value]) => ({
    key,
    value,
    label: key.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase())
  }));
  
  res.json(actionList);
});

// 清理旧日志（管理员）
router.delete('/cleanup', requireAdmin, (req, res) => {
  const { days = 90 } = req.body;
  
  try {
    const db = getDB();
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - parseInt(days));
    
    const result = db.prepare(`DELETE FROM audit_logs WHERE created_at < ?`).run(cutoffDate.toISOString());
    
    res.json({ success: true, deleted: result.changes });
  } catch (err) {
    console.error('[Audit] 清理日志失败:', err.message);
    res.status(500).json({ error: '清理日志失败: ' + err.message });
  }
});

module.exports = router;

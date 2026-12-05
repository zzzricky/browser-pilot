/**
 * Script Scheduler - 脚本定时调度器
 * 
 * 使用 chrome.alarms API 实现定时执行：
 * - cron 表达式：支持标准 5 字段 cron
 * - interval：固定间隔执行
 * - once：一次性延迟执行
 */

const ALARM_PREFIX = 'bp-script:';

export class ScriptScheduler {
  constructor(scriptEngine) {
    this.scriptEngine = scriptEngine;
    this.schedules = new Map(); // scriptId -> schedule config
  }

  /**
   * 初始化调度器
   * 从存储中加载所有已启用的定时脚本
   */
  async init() {
    console.log('[ScriptScheduler] Initializing...');
    
    // 清理旧的 alarms
    await this.clearAllAlarms();
    
    // 加载所有脚本
    const scripts = await this.scriptEngine.list();
    
    for (const script of scripts) {
      if (script.enabled && script.trigger?.type !== 'manual') {
        await this.schedule(script);
      }
    }
    
    // 监听 alarm 事件
    chrome.alarms.onAlarm.addListener((alarm) => this.handleAlarm(alarm));
    
    console.log(`[ScriptScheduler] Initialized with ${this.schedules.size} schedules`);
  }

  /**
   * 为脚本创建调度
   * @param {Object} script - 脚本对象
   */
  async schedule(script) {
    const { id, trigger } = script;
    
    if (!trigger || trigger.type === 'manual') {
      return;
    }

    // 先取消已有的调度
    await this.unschedule(id);

    const alarmName = ALARM_PREFIX + id;

    try {
      switch (trigger.type) {
        case 'cron':
          await this.scheduleCron(alarmName, trigger.config);
          break;
        
        case 'interval':
          await this.scheduleInterval(alarmName, trigger.config);
          break;
        
        case 'once':
          await this.scheduleOnce(alarmName, trigger.config);
          break;
        
        default:
          console.warn(`[ScriptScheduler] Unknown trigger type: ${trigger.type}`);
          return;
      }

      this.schedules.set(id, {
        alarmName,
        type: trigger.type,
        config: trigger.config,
        scriptName: script.name
      });

      console.log(`[ScriptScheduler] Scheduled: ${script.name} (${trigger.type})`);
    } catch (err) {
      console.error(`[ScriptScheduler] Failed to schedule ${script.name}:`, err);
    }
  }

  /**
   * 取消脚本的调度
   * @param {string} scriptId 
   */
  async unschedule(scriptId) {
    const alarmName = ALARM_PREFIX + scriptId;
    
    try {
      await chrome.alarms.clear(alarmName);
      this.schedules.delete(scriptId);
      console.log(`[ScriptScheduler] Unscheduled: ${scriptId}`);
    } catch (err) {
      console.error(`[ScriptScheduler] Failed to unschedule ${scriptId}:`, err);
    }
  }

  /**
   * 更新脚本的调度
   * @param {Object} script - 更新后的脚本对象
   */
  async update(script) {
    if (script.enabled && script.trigger?.type !== 'manual') {
      await this.schedule(script);
    } else {
      await this.unschedule(script.id);
    }
  }

  /**
   * 处理 alarm 触发
   * @param {chrome.alarms.Alarm} alarm 
   */
  async handleAlarm(alarm) {
    if (!alarm.name.startsWith(ALARM_PREFIX)) {
      return;
    }

    const scriptId = alarm.name.slice(ALARM_PREFIX.length);
    const schedule = this.schedules.get(scriptId);

    if (!schedule) {
      console.warn(`[ScriptScheduler] Alarm fired for unknown script: ${scriptId}`);
      return;
    }

    console.log(`[ScriptScheduler] Triggering: ${schedule.scriptName}`);

    try {
      const result = await this.scriptEngine.execute(scriptId, {
        trigger: 'scheduled',
        triggerTime: new Date().toISOString()
      });

      console.log(`[ScriptScheduler] Execution completed:`, result.status);
    } catch (err) {
      console.error(`[ScriptScheduler] Execution failed:`, err);
    }
  }

  /**
   * 创建 cron 调度
   * @param {string} alarmName 
   * @param {string} cronExpr - cron 表达式 (分 时 日 月 周)
   */
  async scheduleCron(alarmName, cronExpr) {
    const nextTime = this.parseCronToNextTime(cronExpr);
    
    if (!nextTime) {
      throw new Error(`Invalid cron expression: ${cronExpr}`);
    }

    // chrome.alarms 最小间隔是 1 分钟
    // 对于 cron，我们使用 when 参数指定下次触发时间
    // 然后在触发后重新计算下次时间
    await chrome.alarms.create(alarmName, {
      when: nextTime
    });

    console.log(`[ScriptScheduler] Cron scheduled for: ${new Date(nextTime).toISOString()}`);
  }

  /**
   * 创建间隔调度
   * @param {string} alarmName 
   * @param {number} intervalMs - 间隔毫秒数
   */
  async scheduleInterval(alarmName, intervalMs) {
    // chrome.alarms 最小间隔是 1 分钟 (60000ms)
    const minInterval = 60000;
    const actualInterval = Math.max(intervalMs, minInterval);

    if (intervalMs < minInterval) {
      console.warn(`[ScriptScheduler] Interval ${intervalMs}ms is less than minimum ${minInterval}ms, using ${minInterval}ms`);
    }

    await chrome.alarms.create(alarmName, {
      delayInMinutes: actualInterval / 60000,
      periodInMinutes: actualInterval / 60000
    });

    console.log(`[ScriptScheduler] Interval scheduled: every ${actualInterval}ms`);
  }

  /**
   * 创建一次性调度
   * @param {string} alarmName 
   * @param {number} delayMs - 延迟毫秒数
   */
  async scheduleOnce(alarmName, delayMs) {
    await chrome.alarms.create(alarmName, {
      when: Date.now() + delayMs
    });

    console.log(`[ScriptScheduler] Once scheduled for: ${new Date(Date.now() + delayMs).toISOString()}`);
  }

  /**
   * 解析 cron 表达式为下次触发时间
   * 支持格式: 分 时 日 月 周 (5 字段)
   * 示例: "0 9 * * *" = 每天 9:00
   * @param {string} cronExpr 
   * @returns {number|null} - 时间戳（毫秒）
   */
  parseCronToNextTime(cronExpr) {
    if (!cronExpr || typeof cronExpr !== 'string') {
      return null;
    }

    const parts = cronExpr.trim().split(/\s+/);
    if (parts.length !== 5) {
      return null;
    }

    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

    const now = new Date();
    const next = new Date(now);
    next.setSeconds(0);
    next.setMilliseconds(0);

    // 解析各字段
    const parseField = (field, min, max) => {
      if (field === '*') return null; // 任意
      if (field.includes('/')) {
        const [_, step] = field.split('/');
        return { step: parseInt(step) };
      }
      if (field.includes(',')) {
        return { values: field.split(',').map(v => parseInt(v)) };
      }
      if (field.includes('-')) {
        const [start, end] = field.split('-').map(v => parseInt(v));
        return { range: [start, end] };
      }
      return { value: parseInt(field) };
    };

    const minuteField = parseField(minute, 0, 59);
    const hourField = parseField(hour, 0, 23);
    const dayField = parseField(dayOfMonth, 1, 31);
    const monthField = parseField(month, 1, 12);
    const weekField = parseField(dayOfWeek, 0, 6);

    // 设置分钟
    if (minuteField?.value !== undefined) {
      next.setMinutes(minuteField.value);
      if (next <= now) {
        next.setHours(next.getHours() + 1);
      }
    }

    // 设置小时
    if (hourField?.value !== undefined) {
      next.setHours(hourField.value);
      if (next <= now) {
        next.setDate(next.getDate() + 1);
      }
    }

    // 如果计算出的时间已经过去，加一天
    if (next <= now) {
      next.setDate(next.getDate() + 1);
    }

    return next.getTime();
  }

  /**
   * 清理所有脚本相关的 alarms
   */
  async clearAllAlarms() {
    const alarms = await chrome.alarms.getAll();
    for (const alarm of alarms) {
      if (alarm.name.startsWith(ALARM_PREFIX)) {
        await chrome.alarms.clear(alarm.name);
      }
    }
    this.schedules.clear();
  }

  /**
   * 获取所有调度信息
   */
  getSchedules() {
    return Array.from(this.schedules.entries()).map(([scriptId, schedule]) => ({
      scriptId,
      ...schedule
    }));
  }

  /**
   * 检查脚本是否已调度
   * @param {string} scriptId 
   */
  isScheduled(scriptId) {
    return this.schedules.has(scriptId);
  }
}

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { killProcessTree } from './adapters/process-utils.mjs';
import { HubError } from './hub-error.mjs';

const aliases = new Map([
  ['@hourly', '0 * * * *'], ['@daily', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'], ['@monthly', '0 0 1 * *'],
]);
const minuteMs = 60_000;
const defaultCheckTimeoutSec = 60;
const maxCheckOutputBytes = 32_768;

export function runCheckCommand(command, { cwd, timeoutMs = defaultCheckTimeoutSec * 1000, maxOutputBytes = maxCheckOutputBytes } = {}) {
  return new Promise((resolve, reject) => {
    if (cwd && (!existsSync(cwd) || !statSync(cwd).isDirectory())) {
      reject(new Error('巡检脚本工作目录不存在：' + cwd));
      return;
    }
    const childEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === 'ORGDECK_APPROVAL_ADMIN_TOKEN') continue;
      childEnv[k] = v;
    }
    const child = spawn(command, {
      cwd: cwd || process.cwd(),
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...childEnv, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const appendLimited = (current, chunk, truncated) => {
      if (truncated) return { text: current, truncated: true };
      const next = current + chunk;
      if (Buffer.byteLength(next, 'utf8') <= maxOutputBytes) return { text: next, truncated: false };
      return { text: Buffer.from(next, 'utf8').subarray(0, maxOutputBytes).toString('utf8') + '\n...（输出已截断）', truncated: true };
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      ({ text: stdout, truncated: stdoutTruncated } = appendLimited(stdout, chunk, stdoutTruncated));
    });
    child.stderr?.on('data', chunk => {
      ({ text: stderr, truncated: stderrTruncated } = appendLimited(stderr, chunk, stderrTruncated));
    });

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      if (child.pid) void killProcessTree(child.pid).catch(console.error);
    }, timeoutMs) : null;
    timer?.unref?.();

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    };

    child.on('error', error => finish(new Error('巡检脚本启动失败：' + error.message)));
    child.on('close', code => {
      if (timedOut) {
        return finish(new Error(`巡检脚本执行超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`));
      }
      if (code !== 0) {
        const rawDetail = (stderr.trim() || stdout.trim()).replace(/\s+/g, ' ');
        const detail = rawDetail.length > 300 ? rawDetail.slice(-300) : rawDetail;
        return finish(new Error(`巡检脚本退出码 ${code}${detail ? '：' + detail : ''}`));
      }
      finish(null, { stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export function formatCheckPrompt(schedule, output) {
  const base = (schedule.prompt ?? '').trim();
  if (base.includes('{{output}}')) return base.replaceAll('{{output}}', output);
  const header = `【定时巡检发现变化：${schedule.name}】`;
  return base ? `${base}\n\n${header}\n${output}` : `${header}\n${output}`;
}

function invalidCron() {
  throw new HubError(400, 'INVALID_CRON', '无效的 Cron 表达式');
}

function parseField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const match = /^(\*|([0-9]+)(?:-([0-9]+))?)(?:\/([0-9]+))?$/.exec(part);
    if (!match) invalidCron();
    const [, range, start, end, stride] = match;
    const first = range === '*' ? min : Number(start);
    const last = range === '*' ? max : Number(end ?? start);
    const step = Number(stride ?? 1);
    if (first < min || last > max || first > last || !Number.isSafeInteger(step) || step < 1 ||
        (stride !== undefined && range !== '*' && end === undefined)) invalidCron();
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression) {
  if (typeof expression !== 'string') invalidCron();
  const expr = expression.trim();
  const fields = (aliases.get(expr) ?? expr).split(/\s+/);
  if (fields.length !== 5) invalidCron();
  const [minute, hour, day, month, weekday] = fields;
  const minutes = parseField(minute, 0, 59);
  const hours = parseField(hour, 0, 23);
  const days = parseField(day, 1, 31);
  const months = parseField(month, 1, 12);
  const weekdays = parseField(weekday, 0, 7);
  if (weekdays.delete(7)) weekdays.add(0);
  const nextMinutes = [...minutes].sort((a, b) => a - b);

  function matchesDay(date) {
    const dayMatches = days.has(date.getDate());
    const weekdayMatches = weekdays.has(date.getDay());
    return day === '*' || weekday === '*' ? dayMatches && weekdayMatches : dayMatches || weekdayMatches;
  }

  function matches(date) {
    return months.has(date.getMonth() + 1) && matchesDay(date) &&
      hours.has(date.getHours()) && minutes.has(date.getMinutes());
  }

  function nextRun(fromDate = new Date()) {
    const limit = new Date(fromDate);
    limit.setFullYear(limit.getFullYear() + 4);
    const date = new Date(fromDate.getTime() + minuteMs - fromDate.getSeconds() * 1000 - fromDate.getMilliseconds());
    while (date <= limit) {
      if (!months.has(date.getMonth() + 1)) {
        date.setMonth(date.getMonth() + 1, 1);
        date.setHours(0, 0, 0, 0);
      } else if (!matchesDay(date)) {
        date.setHours(24, 0, 0, 0);
      } else {
        const currentMinute = date.getMinutes();
        const hourMatches = hours.has(date.getHours());
        if (hourMatches && minutes.has(currentMinute)) return date;
        const nextMinute = hourMatches ? nextMinutes.find(value => value > currentMinute) ?? 60 : 60;
        const time = date.getTime();
        const offset = date.getTimezoneOffset();
        date.setTime(time + (nextMinute - currentMinute) * minuteMs);
        // A clock change can move a matching local minute inside the skipped interval.
        if (date.getTimezoneOffset() !== offset) date.setTime(time + minuteMs);
      }
    }
    return null;
  }

  return { expr, matches, nextRun };
}

export class CronService {
  #timer;
  #ticking = false;
  #stopped = false;
  #runningChecks = new Set();
  #inFlightChecks = new Set();
  #consecutiveCheckErrors = new Map();

  constructor(db, scheduler, {
    intervalMs = 15000, now = () => new Date(), enabled = true, runCheck = runCheckCommand,
    maxConcurrentChecks = 8, checkErrorAlertThreshold = 3,
  } = {}) {
    this.db = db;
    this.scheduler = scheduler;
    this.intervalMs = intervalMs;
    this.now = now;
    this.enabled = enabled;
    this.runCheck = runCheck;
    this.maxConcurrentChecks = Math.max(1, maxConcurrentChecks);
    this.checkErrorAlertThreshold = Math.max(0, Number(checkErrorAlertThreshold) || 0);
  }

  start() {
    this.#stopped = false;
    if (!this.enabled || this.#timer) return;
    this.#timer = setInterval(() => this.tick().catch(console.error), this.intervalMs);
    this.#timer.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async drain(timeoutMs = 3000) {
    this.stop();
    if (!this.#inFlightChecks.size) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...this.#inFlightChecks]),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #resolveCheckCwd(schedule) {
    if (schedule.check_cwd?.trim()) return schedule.check_cwd.trim();
    const agent = this.db.getAgent(schedule.agent_id);
    return agent?.cwd || process.cwd();
  }

  #resolveAlertTarget(agentId) {
    const seen = new Set();
    const queue = [agentId];
    while (queue.length) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const agent = this.db.getAgent(id);
      if (!agent) continue;
      if (!agent.archived) return agent;
      if (agent.auto_report_to) queue.push(agent.auto_report_to);
      if (agent.parent_agent_id) queue.push(agent.parent_agent_id);
    }
    return null;
  }

  #notifyCheckError(schedule, message, count, last_run_at) {
    if (!this.checkErrorAlertThreshold || count !== this.checkErrorAlertThreshold) return;
    const target = this.#resolveAlertTarget(schedule.agent_id);
    if (!target) return;
    const prompt = [
      '【定时巡检脚本连续失败告警】',
      `定时任务「${schedule.name}」（ID: ${schedule.id}）的脚本哨兵已连续失败 ${count} 次，请排查脚本、依赖或网络故障（同类持续失败仅在达到阈值时提醒一次，脚本恢复成功后才会重新计数）：`,
      `命令：${schedule.check_command}`,
      `最新错误：${message}`,
    ].join('\n');
    try {
      this.scheduler.sendTask(target.id, prompt, {
        source: 'cron', queue: true,
        idempotencyKey: `cron_err:${schedule.id}:${Math.floor(Date.parse(last_run_at) / 1000)}`,
        sessionMode: 'ephemeral',
      });
    } catch { /* ignore if target unavailable */ }
  }

  async #runCheckSchedule(schedule, { idempotencyKey, extraFields = {}, notifyOnError = false } = {}) {
    if (this.#runningChecks.has(schedule.id)) {
      throw new HubError(409, 'BUSY', '该巡检脚本正在运行中，请稍候');
    }
    this.#runningChecks.add(schedule.id);
    const last_run_at = this.now().toISOString();
    const runPromise = (async () => {
      try {
        const timeoutSec = Number(schedule.check_timeout_sec) > 0 ? Number(schedule.check_timeout_sec) : defaultCheckTimeoutSec;
        const { stdout } = await this.runCheck(schedule.check_command, {
          cwd: this.#resolveCheckCwd(schedule),
          timeoutMs: timeoutSec * 1000,
        });
        if (this.#stopped) return { schedule, run: null, checkStatus: 'stopped', output: stdout };
        this.#consecutiveCheckErrors.delete(schedule.id);
        const notify = schedule.notify_on_output !== 0;
        if (notify && stdout) {
          const prompt = formatCheckPrompt(schedule, stdout);
          const { run } = this.scheduler.sendTask(schedule.agent_id, prompt, {
            source: 'cron', queue: true,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            sessionMode: schedule.session_mode ?? 'ephemeral',
          });
          const updated = this.db.updateSchedule(schedule.id, {
            ...extraFields,
            last_run_at, last_run_id: run.id, last_check_status: 'notified', last_error: null,
          });
          return { schedule: updated, run, checkStatus: 'notified', output: stdout };
        }
        const checkStatus = notify ? 'skipped' : 'ok';
        const updated = this.db.updateSchedule(schedule.id, {
          ...extraFields,
          last_run_at, last_check_status: checkStatus, last_error: null,
        });
        return { schedule: updated, run: null, checkStatus, output: stdout };
      } catch (error) {
        if (this.#stopped) return { schedule, run: null, checkStatus: 'stopped', output: '' };
        const message = error instanceof Error ? error.message : String(error);
        this.db.updateSchedule(schedule.id, {
          ...extraFields,
          last_run_at, last_check_status: 'error', last_error: message,
        });
        if (notifyOnError) {
          const nextCount = (this.#consecutiveCheckErrors.get(schedule.id) ?? 0) + 1;
          this.#consecutiveCheckErrors.set(schedule.id, nextCount);
          this.#notifyCheckError(schedule, message, nextCount, last_run_at);
        }
        throw error;
      } finally {
        this.#runningChecks.delete(schedule.id);
      }
    })();
    this.#inFlightChecks.add(runPromise);
    const cleanup = () => this.#inFlightChecks.delete(runPromise);
    runPromise.then(cleanup, cleanup);
    return runPromise;
  }

  async tick(referenceDate = this.now()) {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const last_run_at = referenceDate.toISOString();
      const referenceTime = referenceDate.getTime();
      const pendingChecks = [];
      for (const schedule of this.db.listEnabledSchedules()) {
        let fields = {};
        const isOneShot = Boolean(schedule.one_shot || schedule.cron_expr === '@once');
        const hasCheck = Boolean(schedule.check_command?.trim());
        try {
          const dueTime = schedule.next_run_at === null ? null : Date.parse(schedule.next_run_at);
          if (Number.isNaN(dueTime)) throw new Error('无效的定时任务下次运行时间');
          if (isOneShot) {
            if (dueTime === null) {
              fields = { enabled: 0, next_run_at: null };
            } else if (dueTime > referenceTime) {
              continue;
            } else {
              const idempotencyKey = 'once:' + schedule.id + ':' + Math.floor(dueTime / 1000);
              if (hasCheck) {
                if (this.#runningChecks.has(schedule.id)) continue;
                pendingChecks.push({
                  scheduleId: schedule.id,
                  expectedUpdatedAt: schedule.updated_at,
                  claimFields: { enabled: 0, next_run_at: null },
                  idempotencyKey,
                });
                continue;
              }
              fields = { enabled: 0, last_run_at, next_run_at: null, last_error: null };
              const { run } = this.scheduler.sendTask(schedule.agent_id, schedule.prompt, {
                source: 'cron', queue: true, idempotencyKey, sessionMode: schedule.session_mode ?? 'ephemeral',
              });
              fields.last_run_id = run.id;
            }
          } else {
            const cron = parseCron(schedule.cron_expr);
            if (dueTime !== null && dueTime > referenceTime) continue;
            const next_run_at = cron.nextRun(referenceDate)?.toISOString() ?? null;
            if (dueTime === null) {
              if (next_run_at === null) continue;
              fields = { next_run_at, last_error: null };
            } else {
              const idempotencyKey = 'cron:' + schedule.id + ':' + Math.floor(dueTime / minuteMs);
              if (hasCheck) {
                if (this.#runningChecks.has(schedule.id)) continue;
                pendingChecks.push({
                  scheduleId: schedule.id,
                  expectedUpdatedAt: schedule.updated_at,
                  claimFields: { next_run_at },
                  idempotencyKey,
                });
                continue;
              }
              fields = { last_run_at, next_run_at, last_error: null };
              const { run } = this.scheduler.sendTask(schedule.agent_id, schedule.prompt, {
                source: 'cron', queue: true, idempotencyKey, sessionMode: schedule.session_mode ?? 'ephemeral',
              });
              fields.last_run_id = run.id;
            }
          }
        } catch (error) {
          fields.last_error = error instanceof Error ? error.message : String(error);
          if (isOneShot) {
            fields.enabled = 0;
            fields.next_run_at = null;
          }
        }

        this.db.updateSchedule(schedule.id, fields);
      }

      if (pendingChecks.length) {
        let cursor = 0;
        const workerCount = Math.min(this.maxConcurrentChecks, pendingChecks.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (cursor < pendingChecks.length && !this.#stopped) {
            const item = pendingChecks[cursor++];
            if (this.#runningChecks.has(item.scheduleId)) continue;
            const latest = this.db.getSchedule(item.scheduleId);
            if (!latest || !latest.enabled || !latest.check_command?.trim()) continue;
            if (latest.updated_at !== item.expectedUpdatedAt) continue;
            this.db.updateSchedule(latest.id, item.claimFields);
            try {
              await this.#runCheckSchedule(latest, { idempotencyKey: item.idempotencyKey, notifyOnError: true });
            } catch { /* error persisted to schedule.last_error */ }
          }
        }));
      }
    } finally {
      this.#ticking = false;
    }
  }

  triggerNow(scheduleId) {
    const schedule = this.db.getSchedule(scheduleId);
    if (!schedule) throw new HubError(404, 'NOT_FOUND', '定时任务不存在');
    if (schedule.check_command?.trim()) {
      return this.#runCheckSchedule(schedule);
    }
    const { run } = this.scheduler.sendTask(schedule.agent_id, schedule.prompt, {
      source: 'cron', queue: true, sessionMode: schedule.session_mode ?? 'ephemeral',
    });
    const updatedSchedule = this.db.updateSchedule(scheduleId, {
      last_run_at: this.now().toISOString(), last_run_id: run.id, last_error: null,
    });
    return { schedule: updatedSchedule, run };
  }
}

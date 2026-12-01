import { HubError } from './hub-error.mjs';

const aliases = new Map([
  ['@hourly', '0 * * * *'], ['@daily', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'], ['@monthly', '0 0 1 * *'],
]);
const minuteMs = 60_000;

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

  constructor(db, scheduler, { intervalMs = 15000, now = () => new Date(), enabled = true } = {}) {
    this.db = db;
    this.scheduler = scheduler;
    this.intervalMs = intervalMs;
    this.now = now;
    this.enabled = enabled;
  }

  start() {
    if (!this.enabled || this.#timer) return;
    this.#timer = setInterval(() => this.tick().catch(console.error), this.intervalMs);
    this.#timer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async tick(referenceDate = this.now()) {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const last_run_at = referenceDate.toISOString();
      const referenceTime = referenceDate.getTime();
      for (const schedule of this.db.listEnabledSchedules()) {
        let fields = {};
        const isOneShot = Boolean(schedule.one_shot || schedule.cron_expr === '@once');
        try {
          const dueTime = schedule.next_run_at === null ? null : Date.parse(schedule.next_run_at);
          if (Number.isNaN(dueTime)) throw new Error('无效的定时任务下次运行时间');
          if (isOneShot) {
            if (dueTime === null) {
              fields = { enabled: 0, next_run_at: null };
            } else if (dueTime > referenceTime) {
              continue;
            } else {
              fields = { enabled: 0, last_run_at, next_run_at: null, last_error: null };
              const idempotencyKey = 'once:' + schedule.id + ':' + Math.floor(dueTime / 1000);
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
              fields = { last_run_at, next_run_at, last_error: null };
              const idempotencyKey = 'cron:' + schedule.id + ':' + Math.floor(dueTime / minuteMs);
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
    } finally {
      this.#ticking = false;
    }
  }

  triggerNow(scheduleId) {
    const schedule = this.db.getSchedule(scheduleId);
    if (!schedule) throw new HubError(404, 'NOT_FOUND', '定时任务不存在');
    const { run } = this.scheduler.sendTask(schedule.agent_id, schedule.prompt, {
      source: 'cron', queue: true, sessionMode: schedule.session_mode ?? 'ephemeral',
    });
    const updatedSchedule = this.db.updateSchedule(scheduleId, {
      last_run_at: this.now().toISOString(), last_run_id: run.id, last_error: null,
    });
    return { schedule: updatedSchedule, run };
  }
}

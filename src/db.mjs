import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const now = () => new Date().toISOString();
const agentFields = [
  'name', 'role', 'parent_agent_id', 'auto_report_to', 'engine', 'cwd', 'session_id', 'model',
  'effort', 'service_tier', 'permission_mode', 'extra_config_json', 'system_prompt', 'require_approval',
  'status', 'pinned', 'archived', 'last_error',
  'session_turns', 'session_input_tokens', 'session_context_window', 'handoff_summary', 'handoff_updated_at', 'handoff_pending',
  'switched_from_engine',
];
const runFields = [
  'status', 'engine_used', 'model_used', 'effort_used', 'permission_used', 'exit_code', 'final_text',
  'error_message', 'approval_reason', 'input_tokens', 'output_tokens', 'total_tokens',
  'log_path', 'started_at', 'finished_at', 'priority', 'approval_assignee_id', 'escalation_trail_json', 'session_mode',
  'topic_id',
];
const topicFields = [
  'title', 'summary', 'next_question', 'status', 'priority', 'last_run_id', 'resolution', 'resolved_at',
];
const scheduleFields = [
  'agent_id', 'name', 'cron_expr', 'prompt', 'enabled', 'next_run_at', 'last_run_at', 'last_run_id', 'last_error',
  'session_mode', 'one_shot', 'check_command', 'check_cwd', 'check_timeout_sec', 'notify_on_output', 'last_check_status',
];
const runSources = `
  JOIN agents AS agent ON agent.id = run.agent_id
  LEFT JOIN runs AS parent ON parent.id = run.parent_run_id
  LEFT JOIN agents AS sender ON sender.id = parent.agent_id
`;
const runAgentNames = `
  agent.name AS agent_name, agent.role AS agent_role, agent.engine AS agent_engine,
  parent.agent_id AS from_agent_id, sender.name AS from_agent_name
`;
const runOrderAsc = `CASE WHEN status = 'queued' AND started_at IS NULL THEN 1 ELSE 0 END, COALESCE(started_at, created_at), created_at, rowid`;
const runOrderDesc = `CASE WHEN status = 'queued' AND started_at IS NULL THEN 1 ELSE 0 END DESC, COALESCE(started_at, created_at) DESC, created_at DESC, rowid DESC`;

export class HubDatabase {
  constructor(filename) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.sqlite = new DatabaseSync(filename);
    this.sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        parent_agent_id TEXT,
        auto_report_to TEXT,
        engine TEXT NOT NULL,
        cwd TEXT NOT NULL,
        session_id TEXT,
        session_turns INTEGER NOT NULL DEFAULT 0,
        session_input_tokens INTEGER NOT NULL DEFAULT 0,
        session_context_window INTEGER NOT NULL DEFAULT 0,
        handoff_summary TEXT,
        handoff_updated_at TEXT,
        handoff_pending INTEGER NOT NULL DEFAULT 0,
        switched_from_engine TEXT,
        model TEXT,
        effort TEXT,
        service_tier TEXT,
        permission_mode TEXT NOT NULL,
        extra_config_json TEXT,
        system_prompt TEXT,
        require_approval INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'idle',
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        idempotency_key TEXT UNIQUE,
        source TEXT NOT NULL,
        session_mode TEXT NOT NULL DEFAULT 'continue',
        parent_run_id TEXT,
        chain_depth INTEGER NOT NULL DEFAULT 0,
        prompt TEXT NOT NULL,
        attachments_json TEXT,
        status TEXT NOT NULL,
        engine_used TEXT,
        model_used TEXT,
        effort_used TEXT,
        permission_used TEXT,
        exit_code INTEGER,
        final_text TEXT,
        error_message TEXT,
        approval_reason TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        approval_assignee_id TEXT,
        escalation_trail_json TEXT,
        topic_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        log_path TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (run_id, seq)
      );
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        cron_expr TEXT NOT NULL,
        prompt TEXT NOT NULL,
        session_mode TEXT NOT NULL DEFAULT 'ephemeral',
        one_shot INTEGER NOT NULL DEFAULT 0,
        check_command TEXT,
        check_cwd TEXT,
        check_timeout_sec INTEGER NOT NULL DEFAULT 60,
        notify_on_output INTEGER NOT NULL DEFAULT 1,
        last_check_status TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        last_run_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        run_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        recommendation TEXT,
        options_json TEXT,
        multi_select INTEGER NOT NULL DEFAULT 0,
        urgency TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'pending',
        decision_choice TEXT,
        decision_note TEXT,
        decided_run_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        next_question TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'normal',
        created_run_id TEXT,
        last_run_id TEXT,
        resolution TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_by_agent ON runs(agent_id, created_at);
      CREATE INDEX IF NOT EXISTS runs_by_created ON runs(created_at);
      CREATE INDEX IF NOT EXISTS schedules_by_agent ON schedules(agent_id);
      CREATE INDEX IF NOT EXISTS decisions_by_status ON decisions(status, created_at);
      CREATE INDEX IF NOT EXISTS decisions_by_agent ON decisions(agent_id, status);
      CREATE INDEX IF NOT EXISTS topics_by_agent_status ON topics(agent_id, status, updated_at);
    `);
    this.transaction(() => {
      this.#addColumns('agents', {
        system_prompt: 'TEXT', require_approval: 'INTEGER NOT NULL DEFAULT 0',
        session_turns: 'INTEGER NOT NULL DEFAULT 0', session_input_tokens: 'INTEGER NOT NULL DEFAULT 0',
        session_context_window: 'INTEGER NOT NULL DEFAULT 0',
        handoff_summary: 'TEXT', handoff_updated_at: 'TEXT', handoff_pending: 'INTEGER NOT NULL DEFAULT 0',
        switched_from_engine: 'TEXT',
      });
      this.#addColumns('runs', {
        parent_run_id: 'TEXT', chain_depth: 'INTEGER NOT NULL DEFAULT 0', attachments_json: 'TEXT', approval_reason: 'TEXT',
        engine_used: 'TEXT', input_tokens: 'INTEGER', output_tokens: 'INTEGER', total_tokens: 'INTEGER',
        priority: 'INTEGER NOT NULL DEFAULT 0', approval_assignee_id: 'TEXT', escalation_trail_json: 'TEXT',
        session_mode: "TEXT NOT NULL DEFAULT 'continue'",
        topic_id: 'TEXT',
      });
      this.#addColumns('schedules', {
        session_mode: "TEXT NOT NULL DEFAULT 'ephemeral'",
        one_shot: 'INTEGER NOT NULL DEFAULT 0',
        check_command: 'TEXT',
        check_cwd: 'TEXT',
        check_timeout_sec: 'INTEGER NOT NULL DEFAULT 60',
        notify_on_output: 'INTEGER NOT NULL DEFAULT 1',
        last_check_status: 'TEXT',
      });
      this.#addColumns('decisions', {
        multi_select: 'INTEGER NOT NULL DEFAULT 0',
      });
    });
  }

  close() { this.sqlite.close(); }

  #addColumns(table, definitions) {
    const columns = new Set(this.sqlite.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    for (const [column, definition] of Object.entries(definitions)) {
      if (!columns.has(column)) this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  transaction(work) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  getSettings() {
    return Object.fromEntries(this.sqlite.prepare('SELECT key, value FROM settings').all()
      .map(({ key, value }) => [key, JSON.parse(value)]));
  }

  setSettings(patch) {
    return this.transaction(() => {
      const upsert = this.sqlite.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      const timestamp = now();
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) upsert.run(key, JSON.stringify(value), timestamp);
      }
      return this.getSettings();
    });
  }

  insert(table, record) {
    const fields = Object.keys(record);
    const placeholders = fields.map(() => '?').join(', ');
    return this.sqlite.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${placeholders})`)
      .run(...Object.values(record));
  }

  update(table, id, record) {
    const assignments = Object.keys(record).map(field => `${field} = ?`).join(', ');
    if (assignments) {
      this.sqlite.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ?`).run(...Object.values(record), id);
    }
  }

  createAgent(fields) {
    const timestamp = now();
    const id = randomUUID();
    this.insert('agents', {
      id, permission_mode: 'auto', ...pick(fields, agentFields), created_at: timestamp, updated_at: timestamp,
    });
    return this.getAgent(id);
  }

  getAgent(id) { return this.sqlite.prepare('SELECT * FROM agents WHERE id = ?').get(id); }

  getAgentTokenTotals(agentId) {
    return this.sqlite.prepare(`
      SELECT coalesce(sum(input_tokens), 0) AS input_tokens,
        coalesce(sum(output_tokens), 0) AS output_tokens,
        coalesce(sum(total_tokens), 0) AS total_tokens
      FROM runs WHERE agent_id = ?
    `).get(agentId);
  }

  listAgents(includeArchived = false) {
    return this.sqlite.prepare(`
      SELECT agents.*,
        (SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'pending_approval' AND approval_assignee_id IS NULL) AS pending_approvals,
        (SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'pending_approval' AND approval_assignee_id IS NOT NULL) AS internal_approvals,
        (SELECT count(*) FROM decisions WHERE agent_id = agents.id AND status = 'pending') AS pending_decisions,
        (SELECT count(*) FROM topics WHERE agent_id = agents.id AND status = 'open') AS open_topics,
        (SELECT count(*) FROM runs WHERE agent_id = agents.id AND status = 'queued') AS queued_runs,
        (SELECT count(*) FROM schedules WHERE agent_id = agents.id AND enabled = 1) AS active_schedules,
        (SELECT started_at FROM runs WHERE agent_id = agents.id AND status = 'running' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS active_started_at,
        (SELECT coalesce(sum(input_tokens), 0) FROM runs WHERE agent_id = agents.id) AS input_tokens,
        (SELECT coalesce(sum(output_tokens), 0) FROM runs WHERE agent_id = agents.id) AS output_tokens,
        (SELECT coalesce(sum(total_tokens), 0) FROM runs WHERE agent_id = agents.id) AS total_tokens
      FROM agents WHERE (? = 1 OR archived = 0)
      ORDER BY pinned DESC, created_at, rowid
    `).all(Number(includeArchived));
  }

  updateAgent(id, fields) {
    this.update('agents', id, { ...pick(fields, agentFields), updated_at: now() });
    return this.getAgent(id);
  }

  deleteAgent(id) {
    return this.transaction(() => {
      this.sqlite.prepare('UPDATE agents SET parent_agent_id = NULL WHERE parent_agent_id = ?').run(id);
      this.sqlite.prepare('UPDATE agents SET auto_report_to = NULL WHERE auto_report_to = ?').run(id);
      this.sqlite.prepare('UPDATE runs SET approval_assignee_id = NULL WHERE approval_assignee_id = ?').run(id);
      return this.sqlite.prepare('DELETE FROM agents WHERE id = ?').run(id).changes > 0;
    });
  }

  createSchedule(fields) {
    const timestamp = now();
    const id = randomUUID();
    this.insert('schedules', {
      id, ...pick(fields, scheduleFields), created_at: timestamp, updated_at: timestamp,
    });
    return this.getSchedule(id);
  }

  getSchedule(id) { return this.sqlite.prepare('SELECT * FROM schedules WHERE id = ?').get(id); }

  listSchedules(agentId = null) {
    return this.sqlite.prepare(`
      SELECT schedules.*, agent.name AS agent_name, agent.role AS agent_role,
        agent.engine AS agent_engine, agent.archived AS agent_archived
      FROM schedules JOIN agents AS agent ON agent.id = schedules.agent_id
      WHERE (? IS NULL OR schedules.agent_id = ?)
      ORDER BY schedules.created_at, schedules.rowid
    `).all(agentId, agentId);
  }

  listEnabledSchedules() {
    return this.sqlite.prepare('SELECT * FROM schedules WHERE enabled = 1').all();
  }

  updateSchedule(id, fields) {
    this.update('schedules', id, { ...pick(fields, scheduleFields), updated_at: now() });
    return this.getSchedule(id);
  }

  deleteSchedule(id) { return this.sqlite.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0; }

  createRun({
    agent_id, idempotency_key = null, source = 'user', session_mode = 'continue',
    parent_run_id = null, chain_depth = 0, prompt, status = 'queued',
    attachments_json = null, priority = 0, approval_assignee_id = null, escalation_trail_json = null,
    topic_id = null,
  }) {
    const id = randomUUID();
    this.insert('runs', {
      id, agent_id, idempotency_key, source, session_mode, parent_run_id, chain_depth, prompt, attachments_json, status,
      priority, approval_assignee_id, escalation_trail_json, topic_id, created_at: now(),
    });
    return this.getRun(id);
  }

  getRun(id) { return this.sqlite.prepare('SELECT * FROM runs WHERE id = ?').get(id); }

  getLatestEngineLogPath(engine) {
    return this.sqlite.prepare(
      'SELECT log_path FROM runs WHERE engine_used = ? AND log_path IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1'
    ).get(engine)?.log_path ?? null;
  }

  findRunByKey(key) {
    return this.sqlite.prepare('SELECT * FROM runs WHERE idempotency_key = ?').get(key);
  }

  listRuns(agentId, limit = null, { before = null, sourceGroup = null, topicId = null } = {}) {
    const selectCols = `runs.*, EXISTS(SELECT 1 FROM events WHERE events.run_id = runs.id AND events.type IN ('thought', 'tool_call', 'tool_result', 'steer')) AS has_trace`;
    const clauses = ['agent_id = ?'];
    const baseParams = [agentId];
    if (sourceGroup === 'user') clauses.push("source = 'user'");
    else if (sourceGroup === 'auto') clauses.push("source != 'user'");
    if (topicId) {
      clauses.push('(topic_id = ? OR id IN (SELECT created_run_id FROM topics WHERE id = ? AND created_run_id IS NOT NULL))');
      baseParams.push(topicId, topicId);
    }
    if (before != null) {
      const anchor = this.sqlite.prepare(`
        SELECT rowid,
          CASE WHEN status = 'queued' AND started_at IS NULL THEN 1 ELSE 0 END AS q_rank,
          COALESCE(started_at, created_at) AS sort_at,
          created_at
        FROM runs WHERE id = ? AND agent_id = ?
      `).get(before, agentId);
      if (!anchor) return [];
      const limitClause = limit == null ? '' : ' LIMIT ?';
      const params = [...baseParams, anchor.q_rank, anchor.sort_at, anchor.created_at, anchor.rowid];
      if (limit != null) params.push(limit);
      return this.sqlite.prepare(`
        SELECT ${selectCols} FROM runs
        WHERE ${clauses.join(' AND ')}
          AND (CASE WHEN status = 'queued' AND started_at IS NULL THEN 1 ELSE 0 END,
               COALESCE(started_at, created_at), created_at, rowid) < (?, ?, ?, ?)
        ORDER BY ${runOrderDesc}${limitClause}
      `).all(...params).reverse();
    }
    if (limit == null) {
      return this.sqlite.prepare(`SELECT ${selectCols} FROM runs WHERE ${clauses.join(' AND ')} ORDER BY ${runOrderAsc}`).all(...baseParams);
    }
    return this.sqlite.prepare(`SELECT ${selectCols} FROM runs WHERE ${clauses.join(' AND ')} ORDER BY ${runOrderDesc} LIMIT ?`)
      .all(...baseParams, limit).reverse();
  }

  createTopic({
    agent_id, title, summary = '', next_question = null, priority = 'normal',
    created_run_id = null, last_run_id = null,
  }) {
    const id = randomUUID();
    const timestamp = now();
    this.insert('topics', {
      id, agent_id, title, summary, next_question, status: 'open', priority,
      created_run_id, last_run_id: last_run_id ?? created_run_id, resolution: null,
      created_at: timestamp, updated_at: timestamp, resolved_at: null,
    });
    return this.getTopic(id);
  }

  getTopic(id) {
    return this.sqlite.prepare(`
      SELECT topics.*,
        (SELECT count(*) FROM runs WHERE runs.agent_id = topics.agent_id AND (runs.topic_id = topics.id OR runs.id = topics.created_run_id)) AS run_count
      FROM topics WHERE topics.id = ?
    `).get(id);
  }

  listTopics(agentId, { status = 'open', limit = 50 } = {}) {
    const clauses = ['topics.agent_id = ?'];
    const params = [agentId];
    if (status && status !== 'all') {
      clauses.push('topics.status = ?');
      params.push(status);
    }
    return this.sqlite.prepare(`
      SELECT topics.*,
        (SELECT count(*) FROM runs WHERE runs.agent_id = topics.agent_id AND (runs.topic_id = topics.id OR runs.id = topics.created_run_id)) AS run_count
      FROM topics
      WHERE ${clauses.join(' AND ')}
      ORDER BY
        CASE topics.status WHEN 'open' THEN 0 ELSE 1 END,
        CASE topics.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
        topics.updated_at DESC, topics.rowid DESC
      LIMIT ?
    `).all(...params, limit);
  }

  updateTopic(id, fields) {
    const patch = { ...pick(fields, topicFields), updated_at: now() };
    if (patch.status === 'resolved' && patch.resolved_at === undefined) patch.resolved_at = patch.updated_at;
    if (patch.status === 'open') patch.resolved_at = null;
    this.update('topics', id, patch);
    return this.getTopic(id);
  }

  recentRuns(agentId, limit) {
    return this.sqlite.prepare(`
      SELECT * FROM runs WHERE agent_id = ? ORDER BY ${runOrderDesc} LIMIT ?
    `).all(agentId, limit);
  }

  latestMainRun(agentId) {
    return this.sqlite.prepare(`
      SELECT * FROM runs
      WHERE agent_id = ? AND session_mode != 'ephemeral' AND source NOT IN ('approval', 'handoff')
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(agentId);
  }

  listApprovals() {
    return this.sqlite.prepare(`
      SELECT run.*, ${runAgentNames}, assignee.name AS assignee_name, assignee.role AS assignee_role
      FROM runs AS run ${runSources}
      LEFT JOIN agents AS assignee ON assignee.id = run.approval_assignee_id
      WHERE run.status = 'pending_approval' ORDER BY run.created_at, run.rowid
    `).all();
  }

  listActivity({ limit, offset = 0, agentId, status, compact = false }) {
    const promptCol = compact
      ? "CASE WHEN run.status = 'pending_approval' THEN run.prompt ELSE substr(run.prompt, 1, 300) END AS prompt"
      : 'run.prompt';
    return this.sqlite.prepare(`
      SELECT run.id, run.agent_id, ${runAgentNames}, agent.cwd AS agent_cwd,
        run.source, run.parent_run_id, run.chain_depth, run.status,
        ${promptCol}, substr(run.prompt, 1, 300) AS prompt_summary, substr(run.final_text, 1, 300) AS final_text,
        run.error_message, run.approval_reason, run.model_used, run.effort_used,
        run.input_tokens, run.output_tokens, run.total_tokens,
        run.started_at, run.finished_at, run.created_at,
        round((unixepoch(run.finished_at, 'subsec') - unixepoch(run.started_at, 'subsec')) * 1000) AS duration_ms,
        run.session_mode
      FROM runs AS run ${runSources}
      WHERE (? IS NULL OR run.agent_id = ?) AND (? IS NULL OR run.status = ?)
      ORDER BY run.created_at DESC, run.rowid DESC LIMIT ? OFFSET ?
    `).all(agentId, agentId, status, status, limit, offset);
  }

  getUsageSummary(sinceIso = null) {
    const byEngine = this.sqlite.prepare(`
      SELECT coalesce(run.engine_used, agent.engine) AS engine,
        count(run.id) AS run_count,
        coalesce(sum(run.input_tokens), 0) AS input_tokens,
        coalesce(sum(run.output_tokens), 0) AS output_tokens,
        coalesce(sum(run.total_tokens), 0) AS total_tokens
      FROM runs AS run
      JOIN agents AS agent ON agent.id = run.agent_id
      WHERE (? IS NULL OR run.created_at >= ?)
      GROUP BY coalesce(run.engine_used, agent.engine)
      ORDER BY total_tokens DESC, run_count DESC
    `).all(sinceIso, sinceIso);

    const byAgent = this.sqlite.prepare(`
      SELECT agent.id AS agent_id, agent.name AS agent_name, agent.role AS agent_role,
        agent.engine AS agent_engine, agent.archived AS archived,
        agent.session_id AS session_id, agent.session_turns AS session_turns,
        agent.session_input_tokens AS session_input_tokens,
        agent.session_context_window AS session_context_window,
        count(run.id) AS run_count,
        coalesce(sum(run.input_tokens), 0) AS input_tokens,
        coalesce(sum(run.output_tokens), 0) AS output_tokens,
        coalesce(sum(run.total_tokens), 0) AS total_tokens,
        max(run.created_at) AS last_run_at
      FROM agents AS agent
      LEFT JOIN runs AS run ON run.agent_id = agent.id AND (? IS NULL OR run.created_at >= ?)
      WHERE agent.archived = 0 OR run.id IS NOT NULL
      GROUP BY agent.id
      ORDER BY total_tokens DESC, run_count DESC, agent.created_at ASC
    `).all(sinceIso, sinceIso);

    const totals = byEngine.reduce((acc, row) => ({
      run_count: acc.run_count + row.run_count,
      input_tokens: acc.input_tokens + row.input_tokens,
      output_tokens: acc.output_tokens + row.output_tokens,
      total_tokens: acc.total_tokens + row.total_tokens,
    }), { run_count: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 });

    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const recentFailures = this.sqlite.prepare(`
      SELECT coalesce(run.engine_used, agent.engine) AS engine, agent.name AS agent_name, run.error_message AS error_message, run.finished_at AS finished_at
      FROM runs AS run
      JOIN agents AS agent ON agent.id = run.agent_id
      WHERE run.status = 'failed' AND run.error_message IS NOT NULL AND run.created_at >= ?
      ORDER BY run.created_at DESC, run.rowid DESC
      LIMIT 30
    `).all(sixHoursAgo);
    const rateLimitPattern = /rate.?limit|quota|429|额度|限流|exhausted|usage.?limit|too many requests/i;
    const rateLimitByEngine = new Map();
    for (const row of recentFailures) {
      if (!rateLimitByEngine.has(row.engine) && rateLimitPattern.test(row.error_message)) {
        rateLimitByEngine.set(row.engine, row);
      }
    }

    return { totals, byEngine, byAgent, recentRateLimitErrors: [...rateLimitByEngine.values()] };
  }

  nextQueued(agentId) {
    return this.sqlite.prepare(`
      SELECT * FROM runs
      WHERE agent_id = ? AND status = 'queued' AND NOT (source = 'approval' AND session_mode = 'ephemeral')
      ORDER BY priority DESC, created_at, rowid LIMIT 1
    `).get(agentId);
  }

  nextQueuedApproval(agentId) {
    return this.sqlite.prepare(`
      SELECT * FROM runs
      WHERE agent_id = ? AND status = 'queued' AND source = 'approval' AND session_mode = 'ephemeral'
      ORDER BY priority DESC, created_at, rowid LIMIT 1
    `).get(agentId);
  }

  hasActiveReportingSubordinates(agentId) {
    return Boolean(this.sqlite.prepare(`
      SELECT 1 FROM runs AS run
      JOIN agents AS child ON child.id = run.agent_id
      WHERE child.archived = 0
        AND child.id != ?
        AND child.auto_report_to = ?
        AND run.status IN ('running', 'queued', 'pending_approval')
        AND run.source NOT IN ('approval', 'handoff')
      LIMIT 1
    `).get(agentId, agentId));
  }

  mergeQueuedCallback(agentId, { report, runId, chainDepth, maxBatch = 6 }) {
    return this.transaction(() => {
      const existing = this.sqlite.prepare(`
        SELECT * FROM runs
        WHERE agent_id = ? AND status = 'queued' AND source = 'callback' AND idempotency_key LIKE 'callback:%'
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(agentId);
      if (!existing) return null;
      if (existing.prompt.includes(`"run_id": "${runId}"`)) return { merged: existing, duplicate: true };
      const count = (existing.prompt.match(/"run_id": "/g) ?? []).length;
      if (count >= maxBatch) return null;
      const splitAt = existing.prompt.indexOf('\n');
      const body = splitAt >= 0 ? existing.prompt.slice(splitAt + 1) : existing.prompt;
      const mergedPrompt = `收到 ${count + 1} 条下属轮次的自动汇报（已自动合并），请统一验收或决定后续安排。\n${body}\n\n---\n${report}`;
      const merged = this.sqlite.prepare(`
        UPDATE runs SET prompt = ?, chain_depth = max(chain_depth, ?)
        WHERE id = ? AND status = 'queued' RETURNING *
      `).get(mergedPrompt, chainDepth, existing.id);
      return merged ? { merged, duplicate: false } : null;
    });
  }

  cancelQueuedRun(id, reason = 'resolved') {
    return this.transaction(() => {
      const run = this.sqlite.prepare(`
        UPDATE runs SET status = 'stopped', finished_at = ? WHERE id = ? AND status = 'queued' RETURNING *
      `).get(now(), id);
      if (!run) return null;
      const event = this.appendEvent(run, this.nextEventSeq(run.id), 'status', {
        status: run.status, agentStatus: this.getAgent(run.agent_id).status, source: run.source, reason,
      });
      return { run, event };
    });
  }

  cancelQueuedRuns() {
    return this.transaction(() => {
      const cancelledRuns = this.sqlite.prepare(`
        UPDATE runs SET status = 'stopped', finished_at = ? WHERE status = 'queued' RETURNING *
      `).all(now());
      const events = cancelledRuns.map(run => this.appendEvent(run, this.nextEventSeq(run.id), 'status', {
        status: run.status, agentStatus: this.getAgent(run.agent_id).status, source: run.source, reason: 'stop_all',
      }));
      return { cancelledRuns, events };
    });
  }

  updateRun(id, fields) {
    this.update('runs', id, pick(fields, runFields));
    return this.getRun(id);
  }

  appendEvent(run, seq, type, payload) {
    const event = {
      run_id: run.id, agent_id: run.agent_id, seq, type, payload_json: JSON.stringify(payload), created_at: now(),
    };
    const { lastInsertRowid } = this.insert('events', event);
    return { id: lastInsertRowid, ...event };
  }

  listEvents(runId) {
    return this.sqlite.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY seq').all(runId);
  }

  listEventsPage(runId, { offset = 0, limit = 50, types = null } = {}) {
    const typeFilter = Array.isArray(types) && types.length ? types : null;
    const where = typeFilter
      ? `run_id = ? AND type IN (${typeFilter.map(() => '?').join(', ')})`
      : 'run_id = ?';
    const baseParams = typeFilter ? [runId, ...typeFilter] : [runId];
    const total = this.sqlite.prepare(`SELECT count(*) AS total FROM events WHERE ${where}`).get(...baseParams).total;
    const items = this.sqlite.prepare(`SELECT * FROM events WHERE ${where} ORDER BY seq LIMIT ? OFFSET ?`)
      .all(...baseParams, limit, offset);
    return { total, offset, limit, items };
  }

  getHistoryIndex(agentId, { limit = 8, excludeRunId = null } = {}) {
    const total = this.sqlite.prepare(`
      SELECT count(*) AS total FROM runs
      WHERE agent_id = ? AND (? IS NULL OR id != ?) AND source NOT IN ('approval', 'handoff', 'compact')
    `).get(agentId, excludeRunId, excludeRunId).total;
    if (total === 0) return { total: 0, recent: [] };
    const recent = this.sqlite.prepare(`
      SELECT id, engine_used, source, status, created_at, started_at, finished_at,
        substr(prompt, 1, 140) AS prompt_preview, substr(final_text, 1, 160) AS final_preview
      FROM runs
      WHERE agent_id = ? AND (? IS NULL OR id != ?) AND source NOT IN ('approval', 'handoff', 'compact')
      ORDER BY ${runOrderDesc}
      LIMIT ?
    `).all(agentId, excludeRunId, excludeRunId, limit);
    return { total, recent };
  }

  searchRuns({
    agentIds, query = null, source = null, sourceGroup = null, status = null, since = null, until = null,
    includeEvents = false, limit = 20, offset = 0,
  }) {
    if (!Array.isArray(agentIds) || !agentIds.length) return { total: 0, offset, limit, items: [] };
    const clauses = [`run.agent_id IN (${agentIds.map(() => '?').join(', ')})`];
    const params = [...agentIds];
    if (source) { clauses.push('run.source = ?'); params.push(source); }
    if (sourceGroup === 'user') clauses.push("run.source = 'user'");
    else if (sourceGroup === 'auto') clauses.push("run.source != 'user'");
    if (status) { clauses.push('run.status = ?'); params.push(status); }
    if (since) { clauses.push('run.created_at >= ?'); params.push(since); }
    if (until) { clauses.push('run.created_at <= ?'); params.push(until); }
    const needle = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null;
    if (needle) {
      if (includeEvents) {
        clauses.push(`(
          instr(lower(coalesce(run.prompt, '')), ?) > 0 OR
          instr(lower(coalesce(run.final_text, '')), ?) > 0 OR
          instr(lower(coalesce(run.error_message, '')), ?) > 0 OR
          EXISTS(SELECT 1 FROM events e WHERE e.run_id = run.id AND instr(lower(e.payload_json), ?) > 0)
        )`);
        params.push(needle, needle, needle, needle);
      } else {
        clauses.push(`(
          instr(lower(coalesce(run.prompt, '')), ?) > 0 OR
          instr(lower(coalesce(run.final_text, '')), ?) > 0 OR
          instr(lower(coalesce(run.error_message, '')), ?) > 0
        )`);
        params.push(needle, needle, needle);
      }
    }
    const where = clauses.join(' AND ');
    const total = this.sqlite.prepare(`SELECT count(*) AS total FROM runs AS run WHERE ${where}`).get(...params).total;
    const rows = this.sqlite.prepare(`
      SELECT run.id, run.agent_id, agent.name AS agent_name, agent.role AS agent_role,
        coalesce(run.engine_used, agent.engine) AS engine,
        run.source, run.session_mode, run.status, run.created_at, run.started_at, run.finished_at,
        run.prompt, run.final_text, run.error_message,
        (SELECT count(*) FROM events e WHERE e.run_id = run.id) AS event_count
      FROM runs AS run
      JOIN agents AS agent ON agent.id = run.agent_id
      WHERE ${where}
      ORDER BY CASE WHEN run.status = 'queued' AND run.started_at IS NULL THEN 1 ELSE 0 END DESC,
        COALESCE(run.started_at, run.created_at) DESC, run.created_at DESC, run.rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    const clip = (text, max = 240) => {
      if (!text) return null;
      const flat = text.replace(/\s+/g, ' ').trim();
      return flat.length > max ? flat.slice(0, max) + '…' : flat;
    };
    const snippetFor = row => {
      if (!needle) return null;
      for (const [label, text] of [['final', row.final_text], ['prompt', row.prompt], ['error', row.error_message]]) {
        if (!text) continue;
        const idx = text.toLowerCase().indexOf(needle);
        if (idx >= 0) {
          const start = Math.max(0, idx - 80);
          const end = Math.min(text.length, idx + needle.length + 120);
          return `[${label}] ` + (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
        }
      }
      if (includeEvents) {
        const hit = this.sqlite.prepare(
          'SELECT seq, type, payload_json FROM events WHERE run_id = ? AND instr(lower(payload_json), ?) > 0 ORDER BY seq LIMIT 1',
        ).get(row.id, needle);
        if (hit) {
          const idx = hit.payload_json.toLowerCase().indexOf(needle);
          const start = Math.max(0, idx - 60);
          const end = Math.min(hit.payload_json.length, idx + needle.length + 100);
          return `[event#${hit.seq}:${hit.type}] ` + (start > 0 ? '…' : '') + hit.payload_json.slice(start, end) + (end < hit.payload_json.length ? '…' : '');
        }
      }
      return null;
    };

    const items = rows.map(row => ({
      runId: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      agentRole: row.agent_role,
      engine: row.engine,
      source: row.source,
      sessionMode: row.session_mode,
      status: row.status,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      eventCount: row.event_count,
      promptPreview: clip(row.prompt, 220),
      finalPreview: clip(row.final_text, 260),
      ...(row.error_message ? { error: clip(row.error_message, 200) } : {}),
      ...(needle ? { matchedSnippet: snippetFor(row) } : {}),
    }));
    return { total, offset, limit, items };
  }

  nextEventSeq(runId) {
    return this.sqlite.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM events WHERE run_id = ?').get(runId).seq;
  }

  #hydrateDecision(row) {
    if (!row) return null;
    let options = [];
    if (row.options_json) {
      try { const parsed = JSON.parse(row.options_json); if (Array.isArray(parsed)) options = parsed; } catch {}
    }
    return { ...row, multi_select: Boolean(row.multi_select), options };
  }

  createDecision({ agent_id, run_id = null, title, summary, recommendation = null, options = null, multi_select = false, urgency = 'normal' }) {
    const timestamp = now();
    const id = randomUUID();
    this.insert('decisions', {
      id, agent_id, run_id, title, summary, recommendation,
      options_json: Array.isArray(options) && options.length ? JSON.stringify(options) : null,
      multi_select: multi_select ? 1 : 0,
      urgency, status: 'pending', created_at: timestamp, updated_at: timestamp,
    });
    return this.getDecision(id);
  }

  getDecision(id) {
    const row = this.sqlite.prepare(`
      SELECT d.*, agent.name AS agent_name, agent.role AS agent_role
      FROM decisions AS d
      LEFT JOIN agents AS agent ON agent.id = d.agent_id
      WHERE d.id = ?
    `).get(id);
    return this.#hydrateDecision(row);
  }

  listDecisions({ status = 'all', agentId = null, limit = 50 } = {}) {
    const clauses = [];
    const params = [];
    if (status && status !== 'all') { clauses.push('d.status = ?'); params.push(status); }
    if (agentId) { clauses.push('d.agent_id = ?'); params.push(agentId); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const order = status === 'pending'
      ? `CASE d.urgency WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, d.created_at DESC, d.rowid DESC`
      : `CASE WHEN d.status = 'pending' THEN 0 ELSE 1 END, COALESCE(d.decided_at, d.created_at) DESC, d.rowid DESC`;
    return this.sqlite.prepare(`
      SELECT d.*, agent.name AS agent_name, agent.role AS agent_role
      FROM decisions AS d
      LEFT JOIN agents AS agent ON agent.id = d.agent_id
      ${where}
      ORDER BY ${order}
      LIMIT ?
    `).all(...params, limit).map(row => this.#hydrateDecision(row));
  }

  decideDecision(id, { choice, note = null, decidedRunId = null }) {
    const timestamp = now();
    const updated = this.sqlite.prepare(`
      UPDATE decisions
      SET status = 'decided', decision_choice = ?, decision_note = ?, decided_run_id = ?, decided_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(choice, note, decidedRunId, timestamp, timestamp, id);
    return updated.changes > 0 ? this.getDecision(id) : null;
  }

  attachDecisionRun(id, decidedRunId) {
    this.sqlite.prepare('UPDATE decisions SET decided_run_id = ?, updated_at = ? WHERE id = ?')
      .run(decidedRunId, now(), id);
    return this.getDecision(id);
  }

  mergeQueuedDecision(agentId, { decisionBlock, decisionId, maxBatch = 10 }) {
    return this.transaction(() => {
      const existing = this.sqlite.prepare(`
        SELECT * FROM runs
        WHERE agent_id = ? AND status = 'queued' AND source = 'user' AND idempotency_key LIKE 'decision:%'
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(agentId);
      if (!existing) return null;
      if (existing.prompt.includes(`事项 ID：${decisionId}`)) return { merged: existing, duplicate: true };
      const count = (existing.prompt.match(/事项 ID：/g) ?? []).length;
      const addedCount = (decisionBlock.match(/事项 ID：/g) ?? []).length || 1;
      if (count + addedCount > maxBatch) return null;
      const footer = '\n\n请按上述';
      const firstNl = existing.prompt.indexOf('\n');
      const footerIdx = existing.prompt.lastIndexOf(footer);
      const body = existing.prompt.slice(firstNl >= 0 ? firstNl + 1 : 0, footerIdx >= 0 ? footerIdx : undefined).trim();
      const mergedPrompt =
        `【审批看板拍板结果（已自动合并 ${count + addedCount} 条拍板）】\n${body}\n\n---\n${decisionBlock}\n\n` +
        '请按上述全部老板拍板结果统筹推进或安排相关团队执行。';
      const merged = this.sqlite.prepare(`
        UPDATE runs SET prompt = ? WHERE id = ? AND status = 'queued' RETURNING *
      `).get(mergedPrompt, existing.id);
      return merged ? { merged, duplicate: false } : null;
    });
  }

  cancelDecision(id, { note = null } = {}) {
    const timestamp = now();
    const updated = this.sqlite.prepare(`
      UPDATE decisions
      SET status = 'cancelled', decision_note = COALESCE(?, decision_note), decided_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(note, timestamp, timestamp, id);
    return updated.changes > 0 ? this.getDecision(id) : null;
  }

  recoverInterrupted() {
    return this.transaction(() => {
      const timestamp = now();
      const message = 'interrupted_by_restart';
      const interrupted = this.sqlite.prepare(`
        UPDATE runs SET status = 'failed', error_message = ?, finished_at = ?
        WHERE status IN ('running', 'queued') RETURNING *
      `).all(message, timestamp);
      for (const run of interrupted) {
        const seq = this.nextEventSeq(run.id);
        this.appendEvent(run, seq, 'error', { message });
        this.appendEvent(run, seq + 1, 'status', { status: 'failed', agentStatus: 'idle' });
      }
      this.sqlite.prepare(`
        UPDATE agents SET status = 'idle', last_error = ?, updated_at = ?
        WHERE status IN ('running', 'stopping')
      `).run(message, timestamp);
      return interrupted.length;
    });
  }
}

function pick(fields, allowed) {
  return Object.fromEntries(allowed.filter(key => fields[key] !== undefined).map(key => [key, fields[key]]));
}

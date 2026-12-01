process.stdout.write(JSON.stringify({
  decision: 'deny',
  reason: 'OrgDeck 编排环境下禁止使用 Agy 内置 schedule 工具（会阻塞当前会话且进程重启会丢失）。请改用 agent_hub 的 create_schedule 工具（支持循环 cron_expr，以及一次性 run_at / delay_seconds 定时任务）。',
}));

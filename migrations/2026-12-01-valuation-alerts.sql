-- 估值区间主动提醒：每用户一份配置（Webhook 地址经 AES-256-GCM 加密存 webhook_enc，不存明文），见 src/alerts.js
CREATE TABLE IF NOT EXISTS alert_configs (
  user_id        INTEGER PRIMARY KEY,
  enabled        INTEGER NOT NULL DEFAULT 0,
  zones_json     TEXT    NOT NULL DEFAULT '["deep","xover"]',
  cooldown_hours INTEGER NOT NULL DEFAULT 24,
  webhook_enc    TEXT,                          -- AES-GCM 加密的 {webhookUrl}，见 src/crypto.js（context: alerts:<user_id>）
  webhook_hint   TEXT    NOT NULL DEFAULT '',   -- 脱敏展示用（仅域名，不含令牌路径）
  lang           TEXT    NOT NULL DEFAULT 'zh', -- 通知文案语言：zh | en
  last_check_at  TEXT,
  last_sent_at   TEXT,
  last_error     TEXT,
  updated_at     TEXT    NOT NULL
);

-- 按标的记录最近一次观测与触发的估值区间，避免定时检查重复刷屏
CREATE TABLE IF NOT EXISTS alert_item_states (
  user_id         INTEGER NOT NULL,
  item_id         INTEGER NOT NULL,
  symbol          TEXT    NOT NULL,
  last_zone       TEXT,
  last_price      REAL,
  last_alert_zone TEXT,
  last_alert_at   TEXT,
  updated_at      TEXT    NOT NULL,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_alert_item_states_user ON alert_item_states(user_id);

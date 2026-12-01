-- 动态基本面跟踪状态表：按用户 + 标的持久化最近一次财报/新闻异动巡检结果、推送去重键与已复核确认状态，见 src/fundamental-tracking.js
CREATE TABLE IF NOT EXISTS fundamental_item_states (
  user_id              INTEGER NOT NULL,
  item_id              INTEGER NOT NULL,
  symbol               TEXT    NOT NULL,
  status               TEXT    NOT NULL DEFAULT 'aligned', -- aligned | watch | review_needed
  signal_key           TEXT    NOT NULL DEFAULT '',
  source_kind          TEXT    NOT NULL DEFAULT '',        -- sec | financials | official | news
  latest_label         TEXT    NOT NULL DEFAULT '',
  latest_date          TEXT    NOT NULL DEFAULT '',
  latest_url           TEXT    NOT NULL DEFAULT '',
  summary_json         TEXT    NOT NULL DEFAULT '{}',
  valued_at            TEXT    NOT NULL DEFAULT '',
  last_checked_at      TEXT    NOT NULL,
  last_notified_key    TEXT    NOT NULL DEFAULT '',
  last_notified_status TEXT    NOT NULL DEFAULT '',
  last_notified_at     TEXT,
  acknowledged_key     TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_fund_states_user ON fundamental_item_states(user_id);

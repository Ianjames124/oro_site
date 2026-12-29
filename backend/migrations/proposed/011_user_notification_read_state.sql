-- 011_user_notification_read_state.sql   (PROPOSED - not applied)
-- Adds persisted read-state to resident in-app notifications.
-- Additive and backward compatible: one nullable column and one partial index.
-- Existing rows are marked read at migration time so historical notices do not
-- all appear as unread the first time a resident opens the app.
ALTER TABLE user_notifications ADD COLUMN IF NOT EXISTS read_at timestamptz NULL;

UPDATE user_notifications SET read_at = now() WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_notifications_unread
  ON user_notifications (user_id) WHERE read_at IS NULL;

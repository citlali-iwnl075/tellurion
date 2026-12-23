-- Demo-only round summaries, applied after all migrations when the service starts with --demo.
-- They live in the home/deepseek private channel so the demo team rooms stay empty for other tests.
-- One read summary (round demo-r1) and one unread summary (round demo-r2) for screenshots and manual checks.

INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
SELECT 'demo-m1', id, 1, 'demo-m1', 'owner', '老板', 'user', 'desktop', '这一轮的结论先做总结画面。', 1765000000000, 'text'
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
SELECT 'demo-m2', id, 2, 'demo-m2', 'codex', 'Codex', 'openai', 'desktop', '## 结论
- 先做后端，再做画面。', 1765000001000, 'summary'
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
SELECT 'demo-m3', id, 3, 'demo-m3', 'owner', '老板', 'user', 'desktop', '再帮我看一下权限边界。', 1765000002000, 'text'
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
SELECT 'demo-m4', id, 4, 'demo-m4', 'codex', 'Codex', 'openai', 'desktop', '## 结论
- 只能读自己的团队。', 1765000003000, 'summary'
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
UPDATE channel SET channel_seq=4 WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
SELECT id, 'demo-r1', 1, '## 结论
- 先做后端，再做画面。', 1765000001000, 'codex', 'demo-m2', 1765000001500, 1, 1
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';
INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
SELECT id, 'demo-r2', 1, '## 结论
- 只能读自己的团队。', 1765000003000, 'codex', 'demo-m4', NULL, 3, 3
FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='deepseek';

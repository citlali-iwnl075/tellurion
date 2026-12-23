INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
    ('codex','desktop','openai','Codex','openai'),
    ('claude','desktop','anthropic','Claude','anthropic'),
    ('gemini','desktop','google','Gemini','google'),
    ('deepseek','desktop','deepseek','DeepSeek','deepseek');
INSERT INTO team(id,device_id,name) VALUES('lab','desktop','Lab');
INSERT INTO membership(team_id,partner_id) SELECT 'home',id FROM partner;
INSERT INTO membership(team_id,partner_id) VALUES('lab','codex');
INSERT INTO channel(id,team_id,name,kind) VALUES('lab','lab','Lab','team');
INSERT INTO channel(id,team_id,name,kind,partner_id) VALUES('direct','home','Codex','direct','codex');

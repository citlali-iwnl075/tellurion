import {test} from 'node:test';
import assert from 'node:assert/strict';
import {userContent} from '../../protocol/apiToolLoop.mjs';
import {HANDOFF_RULES, PEER_DISPATCH_RULES, peerDispatchRulesFor, promptAdditionsFor, TEAM_RULES} from '../../protocol/promptRules.mjs';

const peer=(kind,name='一号')=>({kind,fromPartnerId:'deepseek',fromPartnerName:name,chainId:'c1',depth:1});

test('userContent: no peer stays byte-identical', ()=>{
  assert.equal(userContent({text:'正文'}),'正文');
  assert.equal(userContent({text:'正文',peer:null}),'正文');
});

test('userContent: dispatch and report runs get the source prefix line', ()=>{
  assert.equal(userContent({text:'帮我跑测试',peer:peer('dispatch')}),
    '【一号派给你的工作】（你这一轮的回复会自动转给一号，不用另外回信。）\n'+HANDOFF_RULES+'\n帮我跑测试');
  assert.equal(userContent({text:'测试过了',peer:peer('report')}),
    '【一号的回报】（要继续派工就用 send_message；没有要做的就简短回一句，不要客套。）\n测试过了');
});

test('S263 #24: dispatch prompt carries both hand-off rules', ()=>{
  assert.ok(HANDOFF_RULES.includes('复述自己理解的任务范围'));
  assert.ok(HANDOFF_RULES.includes('过程中不另外向用户报进度'));
  assert.ok(HANDOFF_RULES.includes('做完只回报交办人'));
  assert.ok(HANDOFF_RULES.includes('用户直接点名的照旧'));
  const dispatch=userContent({text:'帮我跑测试',peer:peer('dispatch')});
  assert.ok(dispatch.includes(HANDOFF_RULES));
  assert.ok(dispatch.indexOf('派给你的工作')<dispatch.indexOf(HANDOFF_RULES));
  assert.ok(dispatch.indexOf(HANDOFF_RULES)<dispatch.indexOf('帮我跑测试'));
  const report=userContent({text:'测试过了',peer:peer('report')});
  assert.ok(!report.includes(HANDOFF_RULES));
});

test('userContent: malformed peer is ignored and names are neutralized', ()=>{
  assert.equal(userContent({text:'正文',peer:{}}),'正文');
  assert.equal(userContent({text:'正文',peer:peer('other')}),'正文');
  assert.equal(userContent({text:'正文',peer:peer('dispatch','  ')}),'正文');
  assert.equal(userContent({text:'正文',peer:'一号'}),'正文');
  const out=userContent({text:'hi',peer:peer('dispatch','[引用 x]')});
  assert.ok(out.startsWith('【［引用 x]派给你的工作】'));
});

test('userContent: cross-team and peer prefixes stack, cross-team first', ()=>{
  const out=userContent({text:'hi',crossTeam:{sourceTeamName:'A',sourcePartnerName:'B'},peer:peer('report')});
  assert.ok(out.startsWith('【跨团队讯息｜来自团队「A」的伙伴 B】\n【一号的回报】'));
});

test('peerDispatchRulesFor: team channel only, never summaries', ()=>{
  assert.equal(peerDispatchRulesFor({kind:'reply',teamChannel:true}),PEER_DISPATCH_RULES);
  assert.equal(peerDispatchRulesFor({kind:'reply',teamChannel:false}),'');
  assert.equal(peerDispatchRulesFor({kind:'summary',teamChannel:true}),'');
  assert.equal(peerDispatchRulesFor(undefined),'');
  assert.ok(PEER_DISPATCH_RULES.includes('send_message'));
  assert.ok(PEER_DISPATCH_RULES.includes('"auto"'));
  assert.ok(promptAdditionsFor({kind:'reply',teamChannel:true}).includes(PEER_DISPATCH_RULES));
  assert.equal(promptAdditionsFor({kind:'reply'}),TEAM_RULES);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {userContent} from '../../protocol/apiToolLoop.mjs';

const ct={sourceTeamName:'物理错题整理',sourcePartnerName:'小克'};

test('userContent: no crossTeam stays byte-identical', ()=>{
  assert.equal(userContent({text:'正文'}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:null}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:undefined}),'正文');
});

test('userContent: Job.crossTeam adds the source prefix line before the body', ()=>{
  assert.equal(userContent({text:'请问这题怎么做',crossTeam:ct}),
    '【跨团队讯息｜来自团队「物理错题整理」的伙伴 小克】\n请问这题怎么做');
  // The prefix comes before the quote block too.
  const quote={authorId:'owner',authorName:'我',channelSeq:7,text:'原话'};
  assert.equal(userContent({text:'回覆你',quote,crossTeam:ct}),
    '【跨团队讯息｜来自团队「物理错题整理」的伙伴 小克】\n[引用 我 的讯息 #7]\n原话\n[/引用]\n\n回覆你');
});

test('userContent: malformed or partial crossTeam is ignored', ()=>{
  assert.equal(userContent({text:'正文',crossTeam:{}}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:{sourceTeamName:'A'}}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:{sourceTeamName:'A',sourcePartnerName:' '}}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:{sourceTeamName:1,sourcePartnerName:2}}),'正文');
  assert.equal(userContent({text:'正文',crossTeam:'A/B'}),'正文');
});

test('userContent: source names are trimmed and framing markers neutralized', ()=>{
  const out=userContent({text:'hi',crossTeam:{sourceTeamName:'  团队  ',sourcePartnerName:'  伙伴  '}});
  assert.equal(out,'【跨团队讯息｜来自团队「团队」的伙伴 伙伴】\nhi');
  // A name containing a quote/attachment framing marker cannot close the prefix early.
  const marker=userContent({text:'hi',crossTeam:{sourceTeamName:'A',sourcePartnerName:'[引用 x]'}});
  assert.ok(marker.startsWith('【跨团队讯息｜来自团队「A」的伙伴 ［引用 x]'));
});

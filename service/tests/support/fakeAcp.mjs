// Synthetic ACP agent; never performs tools or opens a network connection.
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const send=msg=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
const sessionId='session-1';
const update=update=>send({method:'session/update',params:{sessionId,update}});
const chunk=text=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const end=()=>send({id:3,result:{stopReason:'end_turn',usage:{inputTokens:21,outputTokens:8,cachedReadTokens:4}}});
let mode;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params,result,error}=JSON.parse(line);
  if (method==='initialize') {
    assert.deepEqual(params.clientCapabilities,{});
    send({id,result:{protocolVersion:1,agentCapabilities:{}}});
  } else if (method==='session/new') {
    assert.equal(resolve(params.cwd),process.cwd());
    assert.deepEqual(params.mcpServers,[]);
    send({id,result:{sessionId}});
  } else if (method==='session/prompt') {
    assert.equal(params.sessionId,sessionId);
    mode=params.prompt[0].text.match(/fixture-(\w+)/)?.[1];
    const target=params.prompt[0].text.match(/fixture-allow ([a-z0-9-]+)/)?.[1]??'qwen';
    const groups=[
      ['qwen gemini-cli auggie qoder codebuddy snow autohand dirac cline',['--acp']],
      ['kimi cursor opencode goose kiro hermes openclaw dimcode kilo nova devin poolside stakpak vtcode mimo-code omp gitlab-duo minimax-code crow-cli minion-code',['acp']],
      ['vibe pi deepagents glm-agent sigit amp corust-agent fast-agent',[]],
      ['copilot',['--acp','--stdio']],['droid',['exec','--output-format','acp-daemon']],
      ['grok-build',['agent','stdio']],['cortex-code',['acp','serve']],['harn',['serve','acp']],
      ['junie',['--acp=true']],['kimchi',['--mode','acp']],
    ];
    assert.deepEqual(process.argv.slice(2),groups.find(([ids])=>ids.split(' ').includes(target))?.[1]);
    if(target==='vtcode') assert.equal(process.env.VT_ACP_ENABLED,'1');
    if(target==='droid') assert.equal(process.env.DROID_DISABLE_AUTO_UPDATE,'true');
    if(target==='auggie') assert.equal(process.env.AUGMENT_DISABLE_AUTO_UPDATE,'1');
    if (mode==='bad') { process.stdout.write('{bad}\n'); continue; }
    if (mode==='die') process.exit(1);
    if (mode==='limit') { send({id,error:{code:-32603,message:'Usage limit reached'}});continue; }
    send({method:'session/update',params:{sessionId:'wrong',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'leak'}}}});
    update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'hidden'}});
    chunk('你好');
    if (mode==='cancel') continue;
    if (mode==='plain') { end(); continue; }
    if (mode==='fs') { send({id:9,method:'fs/read_text_file',params:{sessionId}}); continue; }
    update({sessionUpdate:'tool_call',toolCallId:'t1',status:'pending'});
    send({id:'ask',method:'session/request_permission',params:{
      sessionId:mode==='wrong'?'wrong':sessionId,
      toolCall:{toolCallId:'t1',kind:'execute',title:'test only',rawInput:{command:'echo test'}},
      options:[{kind:'allow_always',optionId:'always',name:'always'},
        ...(mode==='always'?[]:[{kind:'allow_once',optionId:'once',name:'once'}])]
    }});
  } else if (method==='session/cancel') {
    assert.equal(params.sessionId,sessionId);
    writeFileSync('cancelled','yes');
    process.exit(0);
  } else if (id===9) {
    assert.equal(error.code,-32601); chunk(' blocked');end();
  } else if (id==='ask') {
    const decision=result.outcome;
    if (decision.outcome==='selected') assert.equal(decision.optionId,'once');
    update({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'});
    chunk(' '+decision.outcome);
    end();
  } else process.exit(2);
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const exe=serviceExe();
const temp=resolve(tmpdir());

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

// S121 (#25 B1): GET /v1/channels/{channel}/collaboration pages older summaries with
// ?beforeSummary=<nextSummary>; the cursor is the channel's round_summary rowid.
test('collaboration summaries paging: beforeSummary cursor, nextSummary, strict validation', async t=>{
  const dir=await mkdtemp(join(temp,'cpg-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  client=await startLocal(exe,dir,{demo:true});

  // Seed 101 finalized summaries plus one draft (message_id NULL) and a newer version for pg-101.
  const d=new DatabaseSync(join(dir,'tellurion.sqlite'));
  try{
    const ins=d.prepare(
      "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq) VALUES('general',?,?,?,?,?,?,NULL,1,1)",
    );
    for(let i=1;i<=101;i++){
      const id=String(i).padStart(3,'0');
      ins.run('pg-'+id,1,'body '+id,1700000000+i,'codex','msg-pg-'+id);
    }
    ins.run('pg-101',2,'newest body',1700000200,'codex','msg-pg-101-v2');
    d.prepare(
      "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq) VALUES('general','draft',1,'draft body',1700000300,'codex',NULL,NULL,1,1)",
    ).run();
  }finally{ d.close(); }

  const base='/v1/channels/general/collaboration';
  const first=await client.request(base);
  assert.equal(first.summaries.length,100,'first page holds 100 summaries');
  assert.equal(first.summaries[0].roundId,'pg-101');
  assert.equal(first.summaries[0].version,2);
  assert.equal(first.summaries[0].body,'newest body');
  assert.equal(first.summaries[99].roundId,'pg-002');
  assert.equal(typeof first.nextSummary,'string','nextSummary cursor must be present');
  assert.equal(first.unreadSummaries,100,'unreadSummaries stays on the newest window');

  const second=await client.request(`${base}?beforeSummary=${encodeURIComponent(first.nextSummary)}`);
  assert.equal(second.summaries.length,1,'second page holds the remaining summary');
  assert.equal(second.summaries[0].roundId,'pg-001');
  assert.equal(second.nextSummary??null,null,'no older summaries left');
  assert.equal(second.unreadSummaries,100);

  await fails(client.request(`${base}?beforeSummary=abc`),400,'INVALID');
  await fails(client.request(`${base}?beforeSummary=999999`),400,'INVALID');
  await fails(client.request(`/v1/channels/lab/collaboration?beforeSummary=${encodeURIComponent(first.nextSummary)}`),400,'INVALID');
});

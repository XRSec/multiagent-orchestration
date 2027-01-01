/** Purpose: Exercise restricted scheduler, storage and peer boundaries.
 * Context: Local SQLite, isolated files and no external providers.
 * Usage: node --test tests/memory-curator-isolation.test.ts */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { MemoryCurationSeeder } from '../src/scheduler/memory-curation-seeder.ts';
import { resolveCurationModel } from '../src/scheduler/routine-destination-helper.ts';
import { bindCuration } from '../src/orchestrator/runtime-curation-binding.ts';
import { PeerCommsService } from '../src/orchestrator/peer-comms-service.ts';
import { assertPartnerSelectableForConversation } from '../src/orchestrator/conversation-runtime-helpers.ts';
import { resolveManagedPartnerDefinition } from '../src/orchestrator/managed-harness-partner-resolver.ts';
import { loadPartnerSourceBundle } from '@multiagent/agent-bridge';

const curator = 'memory-curator';
function setup(t: import('node:test').TestContext) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(),'curator-'));
  const store = new DaemonSqliteStore(path.join(stateDir,'test.sqlite'));
  t.after(() => { store.close(); fs.rmSync(stateDir,{recursive:true,force:true}); });
  const {db} = store;
  const board = new GroupBlackboardStore(db,{mbotDir:stateDir});
  new GroupAffairsStore(db);
  const now = '2025-01-01T00:00:00.000Z';
  for (const partnerId of [curator,'alice','bob']) store.upsertPartner({ partnerId, name:partnerId, description:'fixture',
    defaultHarness:'agy',modelTier:'inherit',allowedTools:[],skills:[],mcpServers:[],runtimeEpochSha256:'fixture',updatedAt:now });
  function add(id:string,kind:'group'|'dm',partnerId:string,meta={}) {
    store.createConversation({id,kind,title:id,cwd:stateDir,meta,replyMode:'all',keepAlive:false,createdAt:now,updatedAt:now,
      members:[{conversationId:id,partnerId,harness:'agy',role:'lead',position:0,lastSeenSeq:0}]});
  }
  add('group1','group','alice'); add('group2','group','bob');
  const seeder = new MemoryCurationSeeder({store,stateDir,workspaceRoot:stateDir});
  seeder.seedAll();
  const bind = (id:string,initiatorId:string) => {
    add(id,'dm',curator,{origin:'routine',initiatorId,ephemeral:true});
    return bindCuration(board,{partnerId:curator,conversationId:id})!;
  };
  return {store,db,board,stateDir,seeder,bind,add};
}

test('internal manifest, selection, migration, no self seed and exact preservation',async t=>{
  const {store,db,seeder,stateDir}=setup(t);
  const {manifest:m}=await loadPartnerSourceBundle(path.resolve(import.meta.dirname,'../bundled-partners/memory-curator'));
  assert.ok(m.internalOnly && !m.mainAgent && !m.subagent && !m.mbotControlEnabled);
  assert.deepEqual([...m.nativeTools,...m.skills,...m.mcpServers,...(m.delegatesTo ?? [])],[]);
  assert.throws(()=>assertPartnerSelectableForConversation(store.getPartner(curator)!),/INTERNAL_PARTNER/);
  assert.throws(() => resolveManagedPartnerDefinition({
    agentName: curator, workspaceRoot: stateDir, partnersRootDir: stateDir, stateDir,
  }), /INTERNAL_PARTNER_FORBIDDEN/);
  assert.equal(seeder.ensurePartnerRoutine(curator),false);
  assert.equal(store.getRoutine('rtn_mem_partner_memory-curator'),undefined);
  const id='rtn_mem_group_group1';
  db.exec(`BEGIN; UPDATE routines SET partner_id='lead-orchestrator',prompt='node old --advance',enabled=0,cron_expr='7 5 * * *' WHERE id='${id}'; COMMIT`);
  const before=store.getRoutine(id);
  seeder.seedAll(); seeder.seedAll();
  const after=store.getRoutine(id)!;
  assert.match(after.prompt,/curation_read_delta/);
  assert.deepEqual(after,{...before,partnerId:curator,prompt:after.prompt});
  assert.equal(fs.readdirSync(stateDir).filter(f=>f.includes('.bak.')).length,1);
});

test('model override, memory curation default, auxiliary, unavailable route and startup precedence',()=>{
  const pool={smartRouteStore:{listRoutes:()=>[]}} as unknown as Parameters<typeof resolveCurationModel>[1];
  const settings={defaultMemoryCurationModel:'mem-model',defaultAuxModel:'aux',defaultStartupModel:'startup',defaultHarness:'agy' as const};
  assert.equal(resolveCurationModel({} as never,pool,settings).normalizedModel,'mem-model');
  assert.equal(resolveCurationModel({modelOverride:'forced'} as never,pool,settings).normalizedModel,'forced');
  for(const defaultMemoryCurationModel of [null,'route:missing'])assert.equal(resolveCurationModel({} as never,pool,{...settings,defaultMemoryCurationModel}).normalizedModel,'aux');
  for(const defaultAuxModel of [null,'route:missing'])assert.equal(resolveCurationModel({} as never,pool,{...settings,defaultMemoryCurationModel:null,defaultAuxModel}).normalizedModel,'startup');
});

test('only scoped tools, linked continuations, completed snapshot and group projection',async t=>{
  const {store,db,board,bind,add,stateDir}=setup(t);
  add('child','dm','alice',{sourceGroupId:'group1'});
  db.exec(`BEGIN; UPDATE routines SET created_at='2025-01-01' ; COMMIT`);
  for(const [i,id] of ['group1','child','child','group2'].entries())store.appendMessage({streamSeq:i+1,conversationId:id,
    senderKind:'user',senderId:'user',content:'msg'+i,meta:{sourceSynced:i===2},createdAt:'2025-02-01T00:00:00.000Z'});
  const api=bind('run','rtn_mem_group_group1');
  assert.equal(Object.keys(api).length,6);
  assert.throws(()=>bindCuration(board,{partnerId:curator,conversationId:'group1'}));
  await assert.rejects(api.curation_read_delta({targetId:'group2'} as never));
  const page=await api.curation_read_delta({limit:1}) as {hasMore:boolean;snapshotBound:string};
  assert.equal(page.hasMore,true);
  await assert.rejects(api.curation_advance_watermark());
  assert.equal((await api.curation_read_delta()).evidence.length,1);
  await assert.rejects(api.curation_patch_group_digests({patches:[{op:'ADD',scopeType:'group',keyId:'W-1',content:'no'}]}));
  await assert.rejects(api.curation_patch_partner_memories({ops:[]}));
  await api.curation_patch_group_digests({patches:[{op:'ADD',scopeType:'group',keyId:'S-1',content:'durable'}]});
  const active = await api.curation_read_active_memory() as { scope: { mode: string; targetId: string }; memories: Array<{ keyId: string }> };
  assert.equal(active.scope.mode, 'group');
  assert.equal(active.scope.targetId, 'group1');
  assert.equal(active.memories[0]?.keyId, 'S-1');
  assert.match(fs.readFileSync(path.join(stateDir,'groups/group1/MEMORY.md'),'utf8'),/durable/);
  assert.equal(board.listDigests({scopeType:'group',conversationId:'group2'}).length,0);
  await assert.rejects(api.curation_advance_watermark({snapshotBound:'2099'}));
  await api.curation_advance_watermark({snapshotBound:page.snapshotBound});
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir,'memory-curation-state.json'),'utf8'))['group:group1'].lastReviewedAt,page.snapshotBound);
});

test('partner projections and membership guard rollback',async t=>{
  const {stateDir,bind}=setup(t);
  const api=bind('run','rtn_mem_partner_alice');
  const dm={op:'UPSERT',tier:'dm',content:'short replies',keyId:'style'} as const;
  const group={...dm,tier:'group_private',conversationId:'group1',content:'local rule'} as const;
  await assert.rejects(api.curation_patch_partner_memories({ops:[dm,{...group,conversationId:'group2'}]}));
  assert.deepEqual((await api.curation_read_delta() as {memories:unknown[]}).memories,[]);
  await assert.rejects(api.curation_patch_partner_memories({ops:[{...dm,partnerId:'bob'} as never]}));
  await assert.rejects(api.curation_patch_group_digests({patches:[]}));
  await api.curation_patch_partner_memories({ops:[dm,group]});
  const read=(prefix:string)=>fs.readFileSync(path.join(stateDir,prefix,'partners/alice/MEMORY.md'),'utf8');
  assert.match(read(''),/short replies/);assert.match(read('groups/group1'),/local rule/);
  await api.curation_patch_partner_memories({ops:[{...dm,op:'REVOKE'}]});
  assert.doesNotMatch(read(''),/short replies/);
  await api.curation_advance_watermark();
});

test('peer service blocks curator and legacy routine callers before delivery',async t=>{
  const {store,add}=setup(t);
  add('old','dm','alice',{origin:'routine',initiatorId:'rtn_mem_group_group1'});
  const peers=new PeerCommsService({store} as never);
  for(const ctx of [{conversationId:'group1',partnerId:curator},{conversationId:'old',partnerId:'alice'}]) {
    await assert.rejects(peers.sendToPeer({...ctx,threadId:null},{target:'bob',message:'x'}),/CURATION_CROSS_DOMAIN_FORBIDDEN/);
    await assert.rejects(peers.dispatchCrossConversation({...ctx,threadId:null},{targetConversationId:'group2',message:'x'}),/CURATION_CROSS_DOMAIN_FORBIDDEN/);
  }
});

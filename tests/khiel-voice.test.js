const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createVoiceRouter } = require('../routes/khiel-voice');
const gid = n => 'gid://shopify/Customer/' + n;

test('Khiel voice access, queue, agent handoff and cleanup', async t => {
  let clock = Date.now();
  const env = { NOOD_AGORA_ENABLED: 'true', AGORA_APP_ID:'a'.repeat(32),
    AGORA_APP_CERTIFICATE:'b'.repeat(32), NOOD_AGORA_AGENT_ID:gid(1), NOOD_AGORA_PILOT_ID:[gid(2),gid(3)].join(',') };
  const app = express();
  const authenticate = async req => req.headers.authorization ? {userId:gid(req.headers.authorization)} : null;
  app.use(express.json());
  app.use('/off', createVoiceRouter({env:{}}));
  app.use('/pilot', createVoiceRouter({env:{...env, NOOD_AGORA_PILOT_ID:gid(2)}, authenticate}));
  app.use(createVoiceRouter({env, now:()=>clock, authenticate}));
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const doIt = async (user,action='status',first,base='',device='A') => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + base + '/api/support/khiel/voice',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:user || ''},
      body:JSON.stringify({session:'session-abcdefghijk'+device, action, first, agent:true, userId:gid(1)}),
    });
    return res.json();
  };
  assert.equal((await doIt(1,'status',null,'/off')).error,'disabled');
  assert.equal((await doIt(3,'status',null,'/pilot')).error,'disabled');
  assert.equal((await doIt(null)).error,'signin');
  assert.equal((await doIt(2,'online')).error,'role');
  assert.equal((await doIt(2,'join')).error,'offline');
  assert.equal((await doIt(1,'online')).state,'desk');
  assert.equal((await doIt(1,'online',null,'','B')).error,'other_device');
  assert.equal((await doIt(2,'join')).position,1);
  assert.equal((await doIt(2,'join')).position,1);
  assert.equal((await doIt(3,'join')).position,2);
  const head = await doIt(1);
  assert.equal(head.waiting,2);
  assert.equal((await doIt(3,'answer',head.first)).error,'role');
  assert.equal((await doIt(1,'answer','stale')).error,'changed');
  const agent = await doIt(1,'answer',head.first);
  const caller = await doIt(2);
  assert.ok(caller.token && agent.token);
  assert.equal(agent.channel,caller.channel);
  assert.notEqual(agent.token,caller.token);
  assert.notEqual(agent.uid,caller.uid);
  assert.equal((await doIt(3)).position,1);
  assert.equal((await doIt(3)).token,undefined);
  assert.equal((await doIt(2,'status',null,'','B')).token,undefined);
  assert.equal((await doIt(1,'answer',head.first)).error,'changed');
  assert.equal((await doIt(2,'leave')).state,'idle');
  const next=await doIt(1);
  assert.equal(next.waiting,1);
  assert.notEqual((await doIt(1,'answer',next.first)).channel,caller.channel);
  clock+=26000;
  assert.equal((await doIt(3)).state,'idle');
  assert.equal((await doIt(1)).online,false);
  await doIt(1,'online');
  await doIt(2,'join');
  await doIt(1,'offline');
  assert.equal((await doIt(2)).state,'idle');
});

test('agent email comes only from the authenticated Shopify account', async t => {
  const env = { NOOD_AGORA_ENABLED: 'true', AGORA_APP_ID:'a'.repeat(32),
    AGORA_APP_CERTIFICATE:'b'.repeat(32), NOOD_AGORA_AGENT_EMAIL:'agent@example.test',
    NOOD_AGORA_PILOT_ID:gid(2) };
  const identities = {
    owner:{ userId:gid(1), email:'  AGENT@Example.Test ' },
    customer:{ userId:gid(2), email:'customer@example.test' },
    unknown:{ userId:gid(3) },
    preview:{ userId:gid(1), email:env.NOOD_AGORA_AGENT_EMAIL, developmentTestSession:true },
  };
  const authenticate = async req => identities[req.headers.authorization];
  const app = express();
  app.use(express.json());
  app.use('/pin',createVoiceRouter({env:{...env,NOOD_AGORA_AGENT_ID:gid(9)},authenticate}));
  app.use('/empty',createVoiceRouter({env:{...env,NOOD_AGORA_AGENT_EMAIL:''},authenticate}));
  const byEmail = {...env, NOOD_AGORA_PILOT_ID:'', NOOD_AGORA_PILOT_EMAIL:'CUSTOMER@example.test'};
  app.use('/email',createVoiceRouter({env:byEmail,authenticate}));
  app.use('/both',createVoiceRouter({env:{...byEmail,NOOD_AGORA_PILOT_ID:gid(7)},authenticate}));
  app.use('/same',createVoiceRouter({env:{...byEmail,NOOD_AGORA_PILOT_EMAIL:env.NOOD_AGORA_AGENT_EMAIL},authenticate}));
  app.use('/all',createVoiceRouter({env:{...env,NOOD_AGORA_PILOT_ID:'ALL'},authenticate}));
  app.use('/missing',createVoiceRouter({env:{...env,NOOD_AGORA_PILOT_ID:''},authenticate}));
  app.use(createVoiceRouter({env,authenticate}));
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const run = async (who,action,base='') => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + base + '/api/support/khiel/voice',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:who},
      body:JSON.stringify({action,session:'test-device-session-01',userId:gid(1),email:env.NOOD_AGORA_AGENT_EMAIL,agent:true}),
    });
    return res.json();
  };
  for (const path of ['/all','/missing','/same']) {
    assert.equal((await run('owner','online',path)).error,'disabled');
  }
  assert.equal((await run('customer','status','/both')).error,'disabled');
  assert.equal((await run('unknown','status','/email')).error,'disabled');
  assert.equal((await run('owner','online','/email')).state,'desk');
  assert.equal((await run('customer','join','/email')).position,1);
  assert.equal((await run('owner','online','/empty')).error,'disabled');
  assert.equal((await run('owner','online','/pin')).error,'disabled');
  assert.equal((await run('preview','online')).error,'signin');
  assert.equal((await run('unknown','online')).error,'disabled');
  assert.equal((await run('customer','online')).error,'role');
  assert.equal((await run('owner','online')).state,'desk');
  assert.equal((await run('customer','join')).position,1);
  assert.equal((await run('customer','answer')).error,'role');
  assert.equal((await run('owner','status')).waiting,1);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { PGlite } = require('@electric-sql/pglite');

// An in-memory PostgreSQL engine. No production connection, credentials or external calls.
delete process.env.DATABASE_URL;
process.env.JWT_SECRET = 'local-synthetic-test-only';
const pool = require('../src/db/pool');
const tasks = require('../src/routes/tasks');
const volunteers = require('../src/routes/volunteers');
const sent = [];
let providerCalls = 0;
let failMail = false;
require('../src/services/mailer').sendAssignmentEmail = async (args) => {
  sent.push(args.to);
  if (failMail) throw new Error('fixture mail outage');
};
require('../src/services/gemini').matchVolunteers = async () => {
  providerCalls++;
  throw new Error('fixture provider outage');
};
const matching = require('../src/routes/matching');

test('task creation and reads enforce organization and assignment boundaries', async () => {
  const db = new PGlite();
  let server;
  const original = { query: pool.query, connect: pool.connect };
  try {
    const migration = fs.readFileSync(path.join(__dirname, '../src/migrations/001_init.sql'), 'utf8')
      .replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''); // gen_random_uuid is built into this engine.
    await db.exec(migration);
    const query = async (sql, params = []) => {
      const result = await db.query(sql, params);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    // SELECT may report affectedRows=0 in PGlite. pg rowCount is the returned row count.
    const pgQuery = async (sql, params) => {
      const result = await query(sql, params);
      if (/^\s*SELECT\b|\bRETURNING\b/i.test(sql)) result.rowCount = result.rows.length;
      return result;
    };
    pool.query = pgQuery;
    pool.connect = async () => ({ query: pgQuery, release() {} });
    const ids = await db.query(`INSERT INTO organizations(name, org_code)
      VALUES ('Fixture A','AAAAAA'),('Fixture B','BBBBBB') RETURNING id`);
    const [a,b] = ids.rows.map(x => x.id);
    async function user(org, role, n) {
      const {rows} = await db.query('INSERT INTO users(org_id,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id',
        [org,n+'@example.invalid','unused',role]);
      const id = rows[0].id;
      if(role==='volunteer') await db.query('INSERT INTO volunteer_profiles(user_id,display_name) VALUES($1,$2)',[id,n]);
      return {id,role,org_id:org,email:n+'@example.invalid'};
    }
    const adminA = await user(a,'admin','admin-a'), adminB=await user(b,'admin','admin-b');
    const volunteer = await user(null,'volunteer','volunteer');
    const other = await user(null,'volunteer','other');
    const reports = [];
    for(const org of [a,b]) {
      const {rows}=await db.query("INSERT INTO need_reports(org_id,reporter_name,location,category,description) VALUES($1,'Fixture','Fixture','Food','Fixture') RETURNING id",[org]);
      reports.push(rows[0].id);
    }
    const app=express(); app.use(express.json()); app.use('/tasks',tasks); app.use('/matching',matching); app.use('/volunteers',volunteers);
    server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    async function request(who,method,route='',body) {
      const res=await fetch(origin+(route.startsWith('/matching/') || route.startsWith('/volunteers/') ? route : '/tasks'+route),{method,headers:{Authorization:'Bearer '+jwt.sign(who,process.env.JWT_SECRET),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
      return {status:res.status,json:await res.json()};
    }
    const task={title:'Fixture',description:'Fictional',location:'Demo',category:'Food'};
    assert.equal((await request(adminA,'POST','',{...task,need_report_id:reports[1]})).status,404);
    const count=await db.query('SELECT COUNT(*)::int AS count FROM tasks');
    assert.equal(count.rows[0].count,0);
    const reportStatus=await db.query('SELECT status FROM need_reports WHERE id=$1',[reports[1]]);
    assert.equal(reportStatus.rows[0].status,'pending_review');
    const [aOwn,aOther,bOwn] = await (async()=> {
      const first=await request(adminA,'POST','',{...task,need_report_id:reports[0]});
      const second=await request(adminA,'POST','',task);
      const third=await request(adminB,'POST','',{...task,need_report_id:reports[1]});
      for(const response of [first,second,third]) assert.equal(response.status,201);
      return [first.json.task.id,second.json.task.id,third.json.task.id];
    })();
    assert.equal((await request(adminA,'GET','/'+bOwn)).status,403);
    assert.deepEqual(new Set((await request(adminA,'GET')).json.data.map(x=>x.id)),new Set([aOwn,aOther]));
    assert.deepEqual((await request(volunteer,'GET')).json.data,[]);
    for(const [who,taskId,status] of [[volunteer,aOwn,'accepted'],[volunteer,bOwn,'completed'],[other,aOwn,'accepted'],[volunteer,aOther,'withdrawn']]) {
      await db.query('INSERT INTO volunteer_task_assignments(volunteer_id,task_id,status) VALUES($1,$2,$3)',[who.id,taskId,status]);
    }
    const listed=await request(volunteer,'GET');
    assert.equal(listed.status,200);
    assert.equal(listed.json.total,2);
    assert.deepEqual(new Set(listed.json.data.map(x=>x.id)),new Set([aOwn,bOwn]));
    assert.equal((await request(volunteer,'GET','/'+aOther)).status,403);
    const detail=await request(volunteer,'GET','/'+aOwn);
    assert.equal(detail.status,200);
    assert.equal(detail.json.assignments.length,1);
    assert.equal(detail.json.assignments[0].volunteer_id,volunteer.id);
    assert.ok(!JSON.stringify(detail.json).includes(other.email));
    const adminDetail=await request(adminA,'GET','/'+aOwn);
    assert.equal(adminDetail.json.assignments.length,2);
    // Matching remains useful without a provider, and explicit provider failure falls back.
    delete process.env.ENABLE_AI_VOLUNTEER_MATCHING;
    const matchingTask = await request(adminA,'POST','',{...task,volunteer_count_needed:1});
    const matchId = matchingTask.json.task.id;
    const matchRoute = '/matching/task/'+matchId;
    const suggestions=await request(adminA,'POST',matchRoute+'/suggest',{});
    assert.equal(suggestions.status,200);
    assert.ok(suggestions.json.matches.length>0);
    assert.equal(providerCalls,0);
    process.env.ENABLE_AI_VOLUNTEER_MATCHING='true';
    assert.ok((await request(adminA,'POST',matchRoute+'/suggest',{})).json.matches.length>0);
    assert.equal(providerCalls,1);
    delete process.env.ENABLE_AI_VOLUNTEER_MATCHING;
    failMail=true; // assignment must survive mail failure
    const accepted=await request(adminA,'POST',matchRoute+'/assign',{volunteer_id:volunteer.id});
    assert.equal(accepted.status,201);
    const retry=await request(adminA,'POST',matchRoute+'/assign',{volunteer_ids:[volunteer.id,volunteer.id]});
    assert.equal(retry.status,201);
    assert.equal(retry.json.assignments[0].id,accepted.json.assignments[0].id);
    assert.deepEqual(sent,[volunteer.email]);
    assert.equal((await request(adminA,'POST',matchRoute+'/assign',{volunteer_id:other.id})).status,400);
    assert.equal((await request(adminB,'POST',matchRoute+'/assign',{volunteer_id:other.id})).status,404);
    const assigned=await db.query('SELECT COUNT(*)::int AS count FROM volunteer_task_assignments WHERE task_id=$1',[matchId]);
    assert.equal(assigned.rows[0].count,1);
    for (const capacity of [-1, 0, 1.5, true, null, 1001]) {
      assert.equal((await request(adminA,'POST','',{...task,volunteer_count_needed:capacity})).status,400);
    }
    assert.equal((await request(adminA,'POST',matchRoute+'/assign',{volunteer_ids:['not-uuid']})).status,400);
    const twoTask = await request(adminA,'POST','',{...task,volunteer_count_needed:2});
    const twoId = twoTask.json.task.id;
    const two = await request(adminA,'POST','/matching/task/'+twoId+'/assign',{volunteer_ids:[volunteer.id,other.id]});
    assert.equal(two.status,201);
    assert.equal((await request(adminA,'PATCH','/'+twoId,{volunteer_count_needed:1})).status,409);
    assert.equal((await request(adminB,'PATCH','/'+twoId,{volunteer_count_needed:3})).status,404);
    const [first,second]=[volunteer,other].map(who=>two.json.assignments.find(x=>x.volunteer_id===who.id).id);
    const complete = id => '/volunteers/assignments/'+id+'/complete';
    assert.equal((await request(other,'PATCH',complete(first))).status,404);
    const completed = await request(volunteer,'PATCH',complete(first));
    assert.equal(completed.status,200);
    const repeated = await request(volunteer,'PATCH',complete(first));
    assert.equal(repeated.json.assignment.completed_at,completed.json.assignment.completed_at);
    assert.equal((await request(other,'PATCH',complete(second))).status,200);
    assert.equal((await request(adminA,'GET','/'+twoId)).json.task.status,'completed');
    const withdrawn = await db.query("SELECT id FROM volunteer_task_assignments WHERE task_id=$1 AND volunteer_id=$2",[aOther,volunteer.id]);
    assert.equal((await request(volunteer,'PATCH',complete(withdrawn.rows[0].id))).status,409);
    assert.equal((await request(adminA,'PATCH','/'+matchId,{status:'cancelled'})).status,200);
    assert.equal((await request(volunteer,'PATCH',complete(accepted.json.assignments[0].id))).status,409);
    assert.equal((await request(adminA,'GET','/'+matchId)).json.task.status,'cancelled');

  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    Object.assign(pool,original);
    await db.close();
  }
});

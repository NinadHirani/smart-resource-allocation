/** Real PostgreSQL service-only test. No production URI, no migration on existing data. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const express = require('express');
const jwt = require('jsonwebtoken');

const URI = process.env.SRA_FIXTURE_POSTGRES_URL;
const EXPECTED = 'postgresql://fixture:fixture@127.0.0.1:5432/sra_fixture';
if (URI && URI !== EXPECTED) throw new Error('Refusing non-fixture PostgreSQL connection');
delete process.env.DATABASE_URL;
process.env.JWT_SECRET = 'local-postgres-concurrency-fixture-only';
const pool = require('../src/db/pool');
const notices = [];
require('../src/services/mailer').sendAssignmentEmail = async args => notices.push(args.to);
require('../src/services/gemini').matchVolunteers = async () => { throw new Error('Provider must not run'); };
const tasks = require('../src/routes/tasks');
const matching = require('../src/routes/matching');
const volunteers = require('../src/routes/volunteers');

test('independent PostgreSQL connections preserve assignment capacity and completion', {skip: !URI, timeout: 60000}, async () => {
  const schema = 'fixture_' + randomBytes(8).toString('hex');
  const admin = new Pool({connectionString: URI, connectionTimeoutMillis: 5000});
  let db, server, gateSignal;
  const original = {query: pool.query, connect: pool.connect};

  try {
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({connectionString: URI, options: '-c search_path=' + schema + ',public',
      max: 8, connectionTimeoutMillis: 5000, statement_timeout: 10000});
    const migration = readFileSync(path.join(__dirname,'../src/migrations/001_init.sql'),'utf8');
    await db.query(migration);
    pool.query = (...args) => db.query(...args);
    pool.connect = async () => {
      const client = await db.connect();
      return {
        query(sql, ...args) {
          if (gateSignal && /\bFROM tasks\b/i.test(sql) && /\bFOR UPDATE\b/i.test(sql)) gateSignal();
          return client.query(sql, ...args);
        },
        release: () => client.release(),
      };
    };
    const {rows:[org]} = await db.query("INSERT INTO organizations(name, org_code) VALUES('Fixture', 'TEST01') RETURNING id");
    async function user(role, name) {
      const orgId = role === 'admin' ? org.id : null;
      const {rows:[row]} = await db.query('INSERT INTO users(org_id,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,org_id,email,role',
        [orgId,name+'@example.invalid','unused',role]);
      if (role === 'volunteer') await db.query('INSERT INTO volunteer_profiles(user_id,display_name) VALUES($1,$2)',[row.id,name]);
      return row;
    }
    const manager = await user('admin','manager'), one = await user('volunteer','one'), two = await user('volunteer','two');
    const app = express();
    app.use(express.json());
    app.use('/tasks',tasks);
    app.use('/matching',matching);
    app.use('/volunteers',volunteers);
    server = app.listen(0,'127.0.0.1');
    await new Promise(resolve => server.once('listening',resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    async function request(actor, method, route, body) {
      const response = await fetch(base+route,{method,headers:{
        Authorization:'Bearer '+jwt.sign(actor,process.env.JWT_SECRET),'Content-Type':'application/json'},
        ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
      return {status:response.status, data:await response.json()};
    }
    const newTask = async capacity => {
      const result = await request(manager,'POST','/tasks',{title:'Fixture',description:'Synthetic',
        location:'Fixture',category:'Food',volunteer_count_needed:capacity});
      assert.equal(result.status,201);
      return result.data.task.id;
    };
    const assign = (id, ids) => request(manager,'POST','/matching/task/'+id+'/assign',{volunteer_ids:ids});
    const complete = (actor, id) => request(actor,'PATCH','/volunteers/assignments/'+id+'/complete');
    // Hold the row until both HTTP handlers reach their locking query. This
    // forces genuinely concurrent independent database sessions, not an
    // accidental sequential Promise.all.
    async function race(id, left, right) {
      const gate = await db.connect();
      let timer, requests;
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[id]);
        let arrivals = 0;
        const both = new Promise((resolve,reject) => {
          timer = setTimeout(() => reject(new Error('Both transaction handlers did not reach the task lock')),5000);
          gateSignal = () => { if (++arrivals === 2) resolve(); };
        });
        requests = Promise.all([left(), right()]);
        // Attach immediately so early HTTP failures cannot become unhandled rejections.
        requests.catch(() => {});
        await both;
        clearTimeout(timer);
        gateSignal = null;
        await gate.query('COMMIT');
        return await requests;
      } finally {
        clearTimeout(timer);
        gateSignal = null;
        await gate.query('ROLLBACK').catch(() => {});
        gate.release();
        if (requests) await requests.catch(() => {});
      }
    }
    const capacityOne = await newTask(1);
    const competing = await race(capacityOne, () => assign(capacityOne,[one.id]), () => assign(capacityOne,[two.id]));
    assert.deepEqual(competing.map(x=>x.status).sort(),[201,400]);
    const occupied = await db.query("SELECT COUNT(*)::int AS count FROM volunteer_task_assignments WHERE task_id=$1",[capacityOne]);
    assert.equal(occupied.rows[0].count,1);

    const replay = await newTask(1);
    const before = notices.length;
    const retries = await race(replay,()=>assign(replay,[one.id]),()=>assign(replay,[one.id]));
    assert.deepEqual(retries.map(x=>x.status),[201,201]);
    assert.equal(retries[0].data.assignments[0].id,retries[1].data.assignments[0].id);
    assert.equal(notices.length-before,1);

    const completionTask = await newTask(2);
    const assigned = await assign(completionTask,[one.id,two.id]);
    assert.equal(assigned.status,201);
    const first = assigned.data.assignments.find(x=>x.volunteer_id===one.id);
    const second = assigned.data.assignments.find(x=>x.volunteer_id===two.id);
    const completed = await race(completionTask,()=>complete(one,first.id),()=>complete(two,second.id));
    assert.deepEqual(completed.map(x=>x.status),[200,200]);
    const final = await db.query('SELECT status,completed_at FROM tasks WHERE id=$1',[completionTask]);
    assert.equal(final.rows[0].status,'completed');
    assert.ok(final.rows[0].completed_at);

    const capacityEdit = await newTask(2);
    assert.equal((await assign(capacityEdit,[one.id])).status,201);
    const editRace = await race(capacityEdit,()=>assign(capacityEdit,[two.id]),
      ()=>request(manager,'PATCH','/tasks/'+capacityEdit,{volunteer_count_needed:1}));
    assert.ok([[201,409],[400,200]].some(pair=>pair.every((status,i)=>editRace[i].status===status)));
    const safe = await db.query(`SELECT t.volunteer_count_needed, COUNT(vta.id)::int AS occupied
      FROM tasks t LEFT JOIN volunteer_task_assignments vta ON vta.task_id=t.id
      WHERE t.id=$1 GROUP BY t.id`,[capacityEdit]);
    assert.ok(safe.rows[0].occupied <= safe.rows[0].volunteer_count_needed);
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    Object.assign(pool,original);
    if (db) await db.end();
    await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE').catch(()=>{});
    await admin.end();
  }
});

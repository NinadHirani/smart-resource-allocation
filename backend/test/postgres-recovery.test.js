/** Recovery rehearsal: isolated GitHub Actions PostgreSQL service only.
 * Never read production configuration; never upload backup archives.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const express = require('express');
const jwt = require('jsonwebtoken');

const URI = process.env.SRA_FIXTURE_POSTGRES_URL;
const CONTAINER = process.env.SRA_FIXTURE_POSTGRES_CONTAINER;
const EXPECTED = 'postgresql://fixture:fixture@127.0.0.1:5432/sra_fixture';
if (URI && URI !== EXPECTED) throw new Error('Refusing non-fixture database');
if (CONTAINER && !/^[a-f0-9]{64}$/.test(CONTAINER)) throw new Error('Refusing unknown container id');
delete process.env.DATABASE_URL;
process.env.JWT_SECRET = 'fixture-backup-recovery-only';
const pool = require('../src/db/pool');
const tasks = require('../src/routes/tasks');
const volunteers = require('../src/routes/volunteers');

const SOURCE = 'sra_recovery_source';
const RESTORED = 'sra_recovery_restored';
const ARCHIVE = '/tmp/sra-recovery-fixture.dump';
function command(...args) {
  return execFileSync('docker', ['exec', CONTAINER, ...args], {encoding:'utf8', timeout:30000, stdio:['ignore','pipe','pipe']});
}
function database(name) {
  assert.ok([SOURCE, RESTORED].includes(name));
  return new Pool({connectionString: URI.replace('/sra_fixture', '/' + name), connectionTimeoutMillis:5000, statement_timeout:10000});
}
async function snapshot(db) {
  const data = {};
  for (const table of ['organizations','users','volunteer_profiles','need_reports','tasks','volunteer_task_assignments']) {
    const {rows} = await db.query('SELECT to_jsonb(t) AS row FROM '+table+' AS t ORDER BY id');
    data[table] = rows.map(x=>x.row);
  }
  return data;
}

test('custom-format backup restores all fixture data, constraints and access boundaries', {
  skip: !URI || !CONTAINER, timeout:120000,
}, async () => {
  const admin = new Pool({connectionString:URI,connectionTimeoutMillis:5000});
  const made = [];
  const original = {query:pool.query,connect:pool.connect};
  let source, restored, server;
  try {
    // Confirm this is the disposable service before creating a new database.
    const {rows:[info]} = await admin.query('SELECT current_database() AS db, current_user AS role');
    assert.deepEqual(info,{db:'sra_fixture',role:'fixture'});
    assert.equal(command('psql','-U','fixture','-d','sra_fixture','-Atc','SELECT current_database()').trim(),'sra_fixture');
    for (const name of [SOURCE, RESTORED]) {
      await admin.query('CREATE DATABASE '+name);
      made.push(name);
    }
    source = database(SOURCE);
    await source.query(readFileSync(path.join(__dirname,'../src/migrations/001_init.sql'),'utf8'));
    const {rows:[a,b]} = await source.query("INSERT INTO organizations(name,org_code) VALUES ('Recovery A','RECA01'),('Recovery B','RECB02') RETURNING id");
    async function user(org, role, name) {
      const {rows:[row]} = await source.query("INSERT INTO users(org_id,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,org_id,email,role",[org,name+'@example.invalid','fixture-not-a-password',role]);
      if(role==='volunteer') await source.query("INSERT INTO volunteer_profiles(user_id,display_name,skills) VALUES($1,$2,ARRAY['delivery'])",[row.id,name]);
      return row;
    }
    const managerA=await user(a.id,'admin','manager-a'), managerB=await user(b.id,'admin','manager-b'), volunteer=await user(null,'volunteer','delivery');
    const {rows:[report]} = await source.query("INSERT INTO need_reports(org_id,reporter_name,location,category,description,status) VALUES($1,'Synthetic','Fixture','Food','Synthetic backup data','task_created') RETURNING id",[a.id]);
    const {rows:[task]} = await source.query("INSERT INTO tasks(org_id,need_report_id,created_by,title,description,location,category,status) VALUES($1,$2,$3,'Fixture delivery','Synthetic only','Fixture','Food','in_progress') RETURNING id",[a.id,report.id,managerA.id]);
    const {rows:[other]} = await source.query("INSERT INTO tasks(org_id,created_by,title,description,location,category) VALUES($1,$2,'Other org','Synthetic only','Fixture','Food') RETURNING id",[b.id,managerB.id]);
    const {rows:[assignment]} = await source.query("INSERT INTO volunteer_task_assignments(volunteer_id,task_id,assigned_by) VALUES($1,$2,$3) RETURNING id",[volunteer.id,task.id,managerA.id]);
    const before = await snapshot(source);
    assert.deepEqual(Object.values(before).map(x=>x.length),[2,3,1,1,2,1]);

    command('pg_dump','-U','fixture','-d',SOURCE,'--format=custom','--file='+ARCHIVE);
    assert.match(command('pg_restore','--list',ARCHIVE),/TABLE DATA public volunteer_task_assignments/);
    command('pg_restore','-U','fixture','-d',RESTORED,'--exit-on-error','--single-transaction','--no-owner','--no-privileges',ARCHIVE);
    restored = database(RESTORED);
    assert.deepEqual(await snapshot(restored),before);
    // Verify both uniqueness and referential integrity actually survived.
    await assert.rejects(restored.query('INSERT INTO volunteer_task_assignments(volunteer_id,task_id) VALUES($1,$2)',[volunteer.id,task.id]),{code:'23505'});
    await assert.rejects(restored.query("INSERT INTO tasks(org_id,title,description,location,category) VALUES(gen_random_uuid(),'Invalid','Synthetic','Fixture','Food')"),{code:'23503'});
    const index = await restored.query("SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname='idx_assignments_task'");
    assert.equal(index.rowCount,1);

    // Exercise actual application routes against the restored database.
    pool.query=(...args)=>restored.query(...args);
    pool.connect=()=>restored.connect();
    const app=express(); app.use(express.json()); app.use('/tasks',tasks); app.use('/volunteers',volunteers);
    server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    async function request(actor,method,route) {
      const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method,headers:{
        Authorization:'Bearer '+jwt.sign(actor,process.env.JWT_SECRET),'Content-Type':'application/json'
      },signal:AbortSignal.timeout(10000)});
      return {status:r.status,data:await r.json()};
    }
    assert.equal((await request(managerA,'GET','/tasks/'+task.id)).status,200);
    assert.equal((await request(managerB,'GET','/tasks/'+task.id)).status,403);
    assert.equal((await request(volunteer,'GET','/tasks/'+other.id)).status,403);
    assert.equal((await request(volunteer,'GET','/tasks/'+task.id)).status,200);
    assert.equal((await request(volunteer,'PATCH','/volunteers/assignments/'+assignment.id+'/complete')).status,200);
    assert.equal((await restored.query('SELECT status FROM tasks WHERE id=$1',[task.id])).rows[0].status,'completed');
    assert.deepEqual(await snapshot(source),before);
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    Object.assign(pool,original);
    if(restored) await restored.end();
    if(source) await source.end();
    try { command('rm','-f',ARCHIVE); } catch {}
    for(const name of made.reverse()) await admin.query('DROP DATABASE '+name);
    await admin.end();
  }
});

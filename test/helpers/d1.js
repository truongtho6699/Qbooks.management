import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';

// Minimal D1 over node:sqlite with the real schema and migrations.
export function d1(){
 const db=new DatabaseSync(':memory:');
 db.exec(fs.readFileSync('schema.sql','utf8'));
 for(const f of fs.readdirSync('migrations').sort()){
  const sql=fs.readFileSync('migrations/'+f,'utf8');
  try{db.exec(sql);}catch{ // schema.sql already carries some columns: apply the rest one by one
   for(const part of sql.split(/;\s*\n/))try{db.exec(part);}catch{}
  }
 }
 const stmt=(sql,args=[])=>({
  bind:(...a)=>stmt(sql,a),
  first:async()=>db.prepare(sql).get(...args)??null,
  all:async()=>({results:db.prepare(sql).all(...args)}),
  run:async()=>{const r=db.prepare(sql).run(...args);return {meta:{changes:Number(r.changes)}};},
  _exec:()=>db.prepare(sql).run(...args)
 });
 return {raw:db,prepare:sql=>stmt(sql),batch:async list=>{
  db.exec('BEGIN');
  try{const out=list.map(s=>({meta:{changes:Number(s._exec().changes)}}));db.exec('COMMIT');return out;}
  catch(e){db.exec('ROLLBACK');throw e;}
 }};
}


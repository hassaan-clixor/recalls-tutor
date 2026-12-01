import type {Database} from '../db/client';
import {requireId} from './studio';
import {requireSuperAdmin} from './billing';
import {planDisplay,type PublicPlan} from './site';
// PRD 7.2: a bundle (e.g. MRCOG Part 1 + Part 2) is one subscription with the same 1/3/6/12-month durations that grants every exam in it.
export type BundleOffer={id:string;name:string;exams:{id:string;name:string}[];plans:PublicPlan[]};
const slugOf=(name:string)=>name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,60);
export async function createBundle(db:Database,actorId:string,input:{name:string;examIds:string[]}) {
 await requireSuperAdmin(db,actorId);
 const name=input.name.trim(),ids=[...new Set(input.examIds)];
 if(name.length<3||name.length>80)throw new Error('Give the bundle a name of 3 to 80 characters.');
 if(ids.length<2||ids.length>4)throw new Error('A bundle covers 2 to 4 exams.');
 ids.forEach(requireId);
 const found=await db.query<{id:string}>('SELECT id FROM exams WHERE id=ANY($1::uuid[])',[ids]);
 if(found.length!==ids.length)throw new Error('One of the exams was not found.');
 const slug=slugOf(name);if(!slug)throw new Error('Give the bundle a name with letters or numbers.');
 return db.transaction(async tx=>{
  const [dup]=await tx.query('SELECT 1 FROM bundles WHERE slug=$1',[slug]);if(dup)throw new Error('A bundle with this name already exists.');
  const [b]=await tx.query<{id:string}>('INSERT INTO bundles(name,slug) VALUES($1,$2) RETURNING id',[name,slug]);
  for(const [i,examId] of ids.entries())await tx.query('INSERT INTO bundle_exams(bundle_id,exam_id,position) VALUES($1,$2,$3)',[b.id,examId,i]);
  await tx.query('INSERT INTO audit_log(actor_id,entity_id,action,after_json) VALUES($1,$2,$3,$4::jsonb)',[actorId,b.id,'bundle.created',JSON.stringify({name,examIds:ids})]);
  return b.id;
 });
}
// Public: active bundles that have at least one price on sale, optionally only those containing an exam.
export async function listBundleOffers(db:Database,examId?:string):Promise<BundleOffer[]> {
 const bundles=await db.query<{id:string;name:string}>(`SELECT b.id,b.name FROM bundles b WHERE b.active ${examId?'AND EXISTS(SELECT 1 FROM bundle_exams x WHERE x.bundle_id=b.id AND x.exam_id=$1)':''} ORDER BY b.name`,examId?[examId]:[]);
 const out:BundleOffer[]=[];
 for(const b of bundles){
  const plans=planDisplay(await db.query<{id:string;months:number;priceCents:number;purchasable:boolean}>(`SELECT id,months,price_cents AS "priceCents",stripe_price_id IS NOT NULL AS purchasable FROM plans WHERE bundle_id=$1 AND active AND kind='subscription' ORDER BY months`,[b.id]));
  if(!plans.length)continue;
  out.push({id:b.id,name:b.name,exams:await db.query<{id:string;name:string}>('SELECT e.id,e.name FROM bundle_exams x JOIN exams e ON e.id=x.exam_id WHERE x.bundle_id=$1 ORDER BY x.position',[b.id]),plans});
 }
 return out;
}
export async function listBundlesAdmin(db:Database,actorId:string) {
 await requireSuperAdmin(db,actorId);
 return db.query<{id:string;name:string;examNames:string[]}>(`SELECT b.id,b.name,(SELECT array_agg(e.name ORDER BY x.position) FROM bundle_exams x JOIN exams e ON e.id=x.exam_id WHERE x.bundle_id=b.id) AS "examNames" FROM bundles b WHERE b.active ORDER BY b.created_at`);
}

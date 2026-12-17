import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import express from 'express';
import http from 'node:http';
import ExcelJS from 'exceljs';
import {createApp} from '../server/main.mjs';
import {createWorkbookService} from '../server/workbooks.mjs';
import {previewIntake,createIntake,saveOperationsConfig} from '../server/operations.mjs';
import {validBrazilianDocument} from '../server/criteria.mjs';
const password='Senha de teste individual 123!';
async function fixture(t,{cloud=false}={}){
 const dataDir=mkdtempSync(join(tmpdir(),'oficina-experience-')),app=createApp({dataDir,cloud,sessionSecret:'experience-session-secret-at-least-32-characters'});
 const outer=express();outer.use((req,_res,next)=>{if(cloud&&req.headers['x-test-master']==='yes')req.oficinaMaster=true;next();});outer.use(app);
 const server=await new Promise(resolve=>{const value=outer.listen(0,'127.0.0.1',()=>resolve(value));});
 const store=app.locals.store,origin='http://127.0.0.1:'+server.address().port;
 async function request(path,{method='GET',body,cookie,master=false}={}){
  const r=await fetch(origin+path,{method,headers:{...(body!==undefined?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(master?{'x-test-master':'yes'}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  const raw=await r.text();return{status:r.status,body:r.headers.get('content-type')?.includes('json')?JSON.parse(raw):raw,cookie:r.headers.getSetCookie().find(v=>v.startsWith(cloud?'__Host-oficina_user=':'oficina_user_local='))?.split(';')[0]};
 }
 async function member(role,suffix=role){const email=suffix+'@example.test';const saved=await request('/api/platform/users',{method:'POST',master:true,body:{name:suffix,email,role,active:true,password}});assert.equal(saved.status,201,JSON.stringify(saved.body));const login=await request('/api/auth/login',{method:'POST',body:{email,password}});assert.equal(login.status,200);return{...saved.body,cookie:login.cookie};}
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));store.close();rmSync(dataDir,{recursive:true,force:true});});
 return{store,app,request,member,workbooks:createWorkbookService(store,dataDir)};
}
test('preferências são pessoais; leitor não eleva perfil e senha individual revoga a sessão anterior',async t=>{
 const {request,member}=await fixture(t,{cloud:true}),a=await member('viewer','ana'),b=await member('viewer','bia');
 let result=await request('/api/account',{method:'PATCH',cookie:a.cookie,body:{name:'Ana Preferências',preferences:{theme:'dark',inventoryView:'cards',homePage:'agents'}}});
 assert.equal(result.status,200);assert.equal(result.body.account.preferences.homePage,'dashboard');
 assert.equal((await request('/api/account',{cookie:b.cookie})).body.account.preferences.theme,'light');
 assert.equal((await request('/api/account',{method:'PATCH',cookie:a.cookie,body:{role:'admin'}})).status,400);
 assert.equal((await request('/api/agents',{cookie:a.cookie})).status,403);
 const state=await request('/api/state',{cookie:a.cookie});assert.equal(state.body.agents.items.length,0);
 assert.equal((await request('/api/account/password',{method:'POST',cookie:a.cookie,body:{currentPassword:'errada',newPassword:'Nova senha de teste 123!'}})).status,401);
 result=await request('/api/account/password',{method:'POST',cookie:a.cookie,body:{currentPassword:password,newPassword:'Nova senha de teste 123!'}});
 assert.equal(result.status,200,JSON.stringify(result.body));assert.ok(result.cookie);
 assert.equal((await request('/api/state',{cookie:a.cookie})).status,401);assert.equal((await request('/api/state',{cookie:result.cookie})).status,200);
});
test('critérios de comissão respeitam prioridade, receita líquida e snapshot de OS',async t=>{
 const {store}=await fixture(t);
 const mechanic=store.save('mechanics',{name:'Técnico',commission:{serviceMode:'percent',servicePercent:10,productPercent:2}});
 const service=store.save('services',{name:'Diagnóstico',price:200,defaultHours:2});
 const payload={customer:{name:'Cliente de teste'},vehicle:{plate:'TST1A23',make:'VW',model:'Gol'},mechanic:{id:mechanic.id},items:[{kind:'service',serviceId:service.id,quantity:1,unitPrice:200,hours:2}],discount:20};
 saveOperationsConfig(store,{commissionCriteria:[{id:'regra-base',name:'Base',kind:'service',priority:5,servicePercent:15},{id:'regra-alta',name:'Especialista',kind:'service',mechanicId:mechanic.id,priority:20,minRevenue:180,minHours:2,serviceMode:'both',servicePercent:25,hourlyRate:10}]});
 const preview=previewIntake(store,payload);assert.equal(preview.summary.totalCommission,65);assert.equal(preview.summary.lines[0].appliedRules.criterionName,'Especialista');
 const created=createIntake(store,payload,{idempotencyKey:'criteria-intake'});
 saveOperationsConfig(store,{commissionCriteria:[]});assert.equal(store.get('orders',created.order.id).commissionSnapshot.totalCommission,65);assert.equal(previewIntake(store,payload).summary.totalCommission,18);
 assert.throws(()=>saveOperationsConfig(store,{commissionCriteria:[{name:'Inválido',priority:1,servicePercent:101}]}),/inválido/);
});
test('fornecedor valida documento e telefone, rejeita documento duplicado e aceita campos opcionais',async t=>{
 const {store}=await fixture(t);
 assert.ok(validBrazilianDocument('11.222.333/0001-81'));assert.ok(validBrazilianDocument('12.ABC.345/01DE-35'));assert.equal(validBrazilianDocument('12.ABC.345/01DE-34'),false);assert.equal(validBrazilianDocument('abc11222333000181'),false);assert.ok(validBrazilianDocument('529.982.247-25'));assert.equal(validBrazilianDocument('00000000000'),false);
 const supplier=store.save('suppliers',{name:'Teste documental',document:'11.222.333/0001-81',phone:'+55 (41) 99999-1234',contactName:'Pessoa de teste'});
 assert.equal(supplier.document,'11222333000181');assert.equal(supplier.phone,'(41) 99999-1234');
 assert.throws(()=>store.save('suppliers',{name:'Duplicado',document:supplier.document}),/Já existe/);
 assert.throws(()=>store.save('suppliers',{name:'Inválido',phone:'123'}),/DDD/);
 assert.ok(store.save('suppliers',{name:'Sem documento'}).id);
});
test('agente considera reserva, compra pendente e cotações; proposta idempotente exige confirmação',async t=>{
 const {store,app,request}=await fixture(t),agents=app.locals.agents;
 const supplier=store.save('suppliers',{name:'Fornecedor de demonstração',active:true});
 const part=store.save('inventory',{sku:'AG-F01',name:'Filtro',quantity:2,minQuantity:5,cost:20,salePrice:40});
 store.save('supplierOffers',{supplierId:supplier.id,inventoryId:part.id,unitPrice:20,shippingCost:10,deliveryDays:1,stockQuantity:100});
 const pending=await request('/api/business/purchases',{method:'POST',body:{requestId:randomUUID(),supplierId:supplier.id,branchId:'main',items:[{inventoryId:part.id,quantity:3,unitCost:20}]}});
 assert.equal(pending.status,201,JSON.stringify(pending.body));
 const agent=agents.list().find(row=>row.template==='replenishment'),requestId=randomUUID(),run=await agents.execute(agent.id,{requestId});
 assert.equal(run.status,'completed',JSON.stringify(run));const row=run.result.rows.find(row=>row.inventoryId===part.id);assert.equal(row.quantity,5);assert.equal(row.pendingQuantity,3);assert.equal(row.options.length,1);
 assert.equal((await agents.execute(agent.id,{requestId})).id,run.id);
 const proposals=agents.proposePurchases(run.id);assert.equal(proposals.length,1);assert.deepEqual(agents.proposePurchases(run.id),proposals);
 let state=(await request('/api/state')).body;assert.equal(state.business.purchases.length,1);assert.equal(state.proposals.length,1);
 const confirmed=await request('/api/actions/'+proposals[0].id+'/confirm',{method:'POST',body:{}});assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
 state=(await request('/api/state')).body;assert.equal(state.business.purchases.length,2);assert.equal(state.business.purchases.find(p=>p.id!==pending.body.id).total,110);assert.equal(store.get('inventory',part.id).quantity,2);
});
test('agente detecta relatório desatualizado e não reutiliza chave após mudar configuração',async t=>{
 const {app,store}=await fixture(t),agents=app.locals.agents;
 const part=store.save('inventory',{sku:'AG-P02',name:'Peça',quantity:0,minQuantity:2,cost:10,salePrice:20});
 const agent=agents.list().find(row=>row.template==='replenishment'),requestId=randomUUID(),run=await agents.execute(agent.id,{requestId});
 store.save('inventory',{quantity:1},part.id);assert.throws(()=>agents.proposePurchases(run.id),/mudaram/);
 agents.save({...agent,targetMultiplier:3},agent.id);await assert.rejects(()=>agents.execute(agent.id,{requestId}),/já foi usada/);
});
test('agente financeiro usa títulos reais e agenda respeita responsável desativado',async t=>{
 const {request,app,member,store}=await fixture(t,{cloud:true}),manager=await member('manager');
 const saved=await request('/api/agents',{method:'POST',cookie:manager.cookie,body:{name:'Financeiro diário',template:'finance',schedule:'daily'}});
 assert.equal(saved.status,201);
 await request('/api/business/titles',{method:'POST',master:true,body:{requestId:randomUUID(),direction:'payable',description:'Aluguel de teste',amount:120,dueDate:'2020-01-01',competenceDate:'2020-01-01'}});
 const run=await app.locals.agents.tick();assert.equal(run.status,'completed');assert.equal(run.result.rows[0].remaining,120);assert.equal(run.result.rows[0].overdue,true);assert.equal(await app.locals.agents.tick(),null);
 const row=JSON.parse(store.raw.prepare('SELECT data FROM platform_users WHERE id=?').get(manager.id).data);row.active=false;store.raw.prepare('UPDATE platform_users SET data=? WHERE id=?').run(JSON.stringify(row),manager.id);
 await assert.rejects(()=>app.locals.agents.execute(saved.body.id),/permissão/);
});
test('colagem de células é atômica, preserva tipos e versão, permite expansão sem fórmulas',async t=>{
 const {workbooks}=await fixture(t),{workbook}=await workbooks.create({name:'Colagem',rows:1,columns:2});
 const result=workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:0,column:0,value:'0002'},{row:0,column:1,value:123.45},{row:2,column:2,value:true}]});
 assert.equal(result.workbook.version,2);const view=workbooks.get(workbook.id);assert.equal(view.sheet.rowCount,3);assert.deepEqual(view.sheet.rows[0],['0002',123.45,null]);assert.equal(view.sheet.rows[2][2],true);assert.equal(view.sheet.headers[2],'Coluna 3');
 assert.throws(()=>workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:0,column:0,value:'x'}]}),/versão|alterad/i);
 assert.throws(()=>workbooks.patchCells(workbook.id,{expectedVersion:2,cells:[{row:0,column:0,value:'x'},{row:0,column:1,value:{bad:true}}]}),/valor/i);
 assert.equal(workbooks.get(workbook.id).sheet.rows[0][0],'0002');assert.equal(workbooks.get(workbook.id).workbook.version,2);
 const book=new ExcelJS.Workbook();await book.xlsx.load((await workbooks.download(workbook.id,'current')).buffer);assert.equal(book.worksheets[0].getCell('A2').value,'0002');
});
test('agente de planilha lê dados reais, encontra duplicidades e checklist persiste para download',async t=>{
 const {app,request,workbooks}=await fixture(t),{workbook}=await workbooks.create({name:'Estoque conferir',template:'inventory',rows:2});
 workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:0,column:0,value:'DEMO-01'},{row:1,column:0,value:'DEMO-01'}]});
 const agent=app.locals.agents.save({name:'Conferência',template:'workbooks',workbookId:workbook.id});
 const run=await app.locals.agents.execute(agent.id);assert.equal(run.status,'completed');assert.equal(run.result.rows.length,1);assert.equal(run.result.workbook.version,2);
 const result=await request('/api/readiness/ai',{method:'PATCH',body:{status:'progress',notes:'Conta de teste pendente'}});assert.equal(result.status,200);
 const ai=result.body.items.find(row=>row.id==='ai');assert.equal(ai.status,'progress');assert.equal(ai.verifiedConnection,false);
 const doc=await request('/api/readiness/document');assert.equal(doc.status,200);assert.match(doc.body,/Conta de teste pendente/);assert.match(doc.body,/\[x\].*Menu organizado/);
});
test('modelo conectado ao agente não pode gravar mesmo que solicite ferramenta mutante',async t=>{
 const {app,request,store}=await fixture(t);const requests=[];
 const provider=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);requests.push(body);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(requests.length===1?{message:{role:'assistant',content:'',tool_calls:[{function:{name:'create_purchase',arguments:{supplierId:'inventado',items:[]}}}]},done:true}:{message:{role:'assistant',content:'Análise concluída sem alterações.'},done:true}));});
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
 const configured=await request('/api/settings',{method:'PATCH',body:{ai:{provider:'ollama',model:'fixture',baseUrl:'http://127.0.0.1:'+provider.address().port}}});assert.equal(configured.status,200);
 const agent=app.locals.agents.save({name:'Análise com modelo de teste',template:'finance',useAI:true});
 const run=await app.locals.agents.execute(agent.id);assert.equal(run.status,'completed',JSON.stringify(run));assert.match(run.result.aiSummary,/Nenhum registro foi alterado|sem alterações/);
 assert.ok(!requests[0].tools.some(tool=>tool.function.name==='create_purchase'||tool.function.name==='run_agent'));
 assert.equal(store.raw.prepare('SELECT COUNT(*) n FROM assistant_proposals').get().n,0);
});
test('colagem que toca fórmula ou amplia pasta com fórmulas não grava nenhuma célula',async t=>{
 const {workbooks}=await fixture(t),book=new ExcelJS.Workbook(),sheet=book.addWorksheet('Cálculo');
 sheet.addRow(['Valor','Dobro']);sheet.addRow([10,{formula:'A2*2',result:20}]);
 const {workbook}=await workbooks.upload(Buffer.from(await book.xlsx.writeBuffer()),'formula.xlsx');
 assert.throws(()=>workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:0,column:0,value:12},{row:0,column:1,value:24}]}),/fórmula/);
 assert.equal(workbooks.get(workbook.id).sheet.rows[0][0],10);
 assert.throws(()=>workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:2,column:0,value:5}]}),/limites/);
 assert.equal(workbooks.get(workbook.id).workbook.version,1);
 workbooks.patchCells(workbook.id,{expectedVersion:1,cells:[{row:0,column:0,value:12}]});
 assert.equal(workbooks.get(workbook.id).workbook.needsRecalculation,true);
});

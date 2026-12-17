import {DomainError} from './db.mjs';
export const DEFAULT_PREFERENCES={theme:'light',homePage:'chat',inventoryView:'list',defaultBranchId:'all',density:'comfortable',showIllustrations:true,voiceAutoSend:false,voiceReadReplies:false,agentNotifications:true};
const PAGES=new Set(['chat','dashboard','orders','inventory','workbooks','agents','records','pos','floor']);
const fail=message=>{throw new DomainError(message);};
const field=(value,label,max)=>{if(typeof value!=='string'||value.length>max)fail(label+' inválido.');return value.trim();};
export function accountFor(store,identity={id:'owner',name:'Responsável pela oficina',role:'admin'}){
  const saved=store.getSetting('account:'+identity.id)||{};
  return {id:identity.id,name:saved.name||identity.name,email:identity.email||'',phone:saved.phone||'',jobTitle:saved.jobTitle||'',role:identity.role,master:identity.id==='owner',preferences:{...DEFAULT_PREFERENCES,...saved.preferences},updatedAt:saved.updatedAt||null};
}
export function registerAccountRoutes(app,store){
  app.get('/api/account',(req,res)=>res.json({account:accountFor(store,req.oficinaIdentity)}));
  app.patch('/api/account',(req,res,next)=>{
    try{
      if(!req.body||typeof req.body!=='object'||Array.isArray(req.body))fail('Preferências inválidas.');
      const keys=['name','phone','jobTitle','preferences'];if(Object.keys(req.body).some(key=>!keys.includes(key)))fail('Altere apenas seus dados pessoais e preferências.');
      const identity=req.oficinaIdentity;if(!identity||identity.role==='integration')throw new DomainError('Entre com sua conta.',401);
      const prior=accountFor(store,identity),input=req.body,next={name:prior.name,phone:prior.phone,jobTitle:prior.jobTitle,preferences:{...prior.preferences}};
      for(const key of ['name','phone','jobTitle'])if(input[key]!==undefined)next[key]=field(input[key],key,key==='phone'?40:120);
      if(!next.name)fail('Informe seu nome.');
      if(input.preferences!==undefined){
        if(!input.preferences||typeof input.preferences!=='object'||Array.isArray(input.preferences))fail('Preferências inválidas.');
        for(const[key,value]of Object.entries(input.preferences)){
          if(!Object.hasOwn(DEFAULT_PREFERENCES,key))fail('Preferência não reconhecida.');
          if(typeof DEFAULT_PREFERENCES[key]==='boolean'&&typeof value!=='boolean')fail('Preferência deve estar ligada ou desligada.');
          next.preferences[key]=value;
        }
      }
      const p=next.preferences;
      if(!['light','dark','system'].includes(p.theme)||!['list','cards'].includes(p.inventoryView)||!['comfortable','compact'].includes(p.density)||!PAGES.has(p.homePage))fail('Opção de aparência inválida.');
      if(p.defaultBranchId!=='all')store.validateBranch(p.defaultBranchId);
      if(!['admin','manager'].includes(identity.role)&&['chat','agents'].includes(p.homePage))p.homePage='dashboard';
      if(identity.role==='operator'&&['records','pos'].includes(p.homePage))fail('Seu perfil não permite essa página inicial.');
      next.updatedAt=new Date().toISOString();store.setSetting('account:'+identity.id,next);
      res.json({account:accountFor(store,identity)});
    }catch(error){next(error);}
  });
  return {state:req=>({account:accountFor(store,req.oficinaIdentity)})};
}

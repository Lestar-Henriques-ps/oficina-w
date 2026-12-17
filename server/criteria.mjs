import {randomUUID} from 'node:crypto';
const invalid=message=>{throw Object.assign(new Error(message),{status:400});};
const normalize=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
const numeric=(value,label,max=1e9)=>{if(value===''||value===null||value===undefined)return null;const n=Number(value);if(!Number.isFinite(n)||n<0||n>max)invalid(label+' inválido.');return n;};
export function validateCommissionCriteria(store,input){
  if(!Array.isArray(input)||input.length>40)invalid('Cadastre até 40 critérios de comissão.');
  const ids=new Set();
  return input.map((value,index)=>{
    if(!value||typeof value!=='object'||Array.isArray(value))invalid('Critério de comissão inválido.');
    const id=String(value.id||randomUUID());if(!/^[a-zA-Z0-9_-]{4,100}$/.test(id)||ids.has(id))invalid('Identificador de critério inválido ou repetido.');ids.add(id);
    const name=String(value.name||'').trim();if(!name||name.length>120)invalid('Informe um nome de até 120 caracteres para o critério.');
    const kind=value.kind||'any';if(!['any','part','service'].includes(kind))invalid('Tipo de item do critério inválido.');
    const mechanicId=value.mechanicId||null,serviceId=value.serviceId||null,branchId=value.branchId||null;
    if(mechanicId)store.get('mechanics',mechanicId);if(serviceId)store.get('services',serviceId);if(branchId)store.validateBranch(branchId);
    const category=String(value.category||'').trim();if(category.length>150)invalid('Categoria muito longa.');
    const priority=numeric(value.priority??10,'Prioridade',1000);if(!Number.isInteger(priority))invalid('Prioridade deve ser um número inteiro.');
    const minRevenue=numeric(value.minRevenue,'Receita mínima'),maxRevenue=numeric(value.maxRevenue,'Receita máxima'),minHours=numeric(value.minHours,'Horas mínimas',100000),maxHours=numeric(value.maxHours,'Horas máximas',100000);
    if(minRevenue!==null&&maxRevenue!==null&&minRevenue>maxRevenue||minHours!==null&&maxHours!==null&&minHours>maxHours)invalid('O limite mínimo não pode superar o máximo.');
    const serviceMode=value.serviceMode||null;if(serviceMode&&!['percent','hourly','both'].includes(serviceMode))invalid('Modalidade do critério inválida.');
    const productPercent=numeric(value.productPercent,'Percentual dos produtos',100),servicePercent=numeric(value.servicePercent,'Percentual dos serviços',100),hourlyRate=numeric(value.hourlyRate,'Valor por hora',1e6);
    if(productPercent===null&&servicePercent===null&&hourlyRate===null&&!serviceMode)invalid('Defina pelo menos uma regra para aplicar.');
    if(value.active!==undefined&&typeof value.active!=='boolean')invalid('Estado do critério inválido.');
    return {id,name,active:value.active!==false,priority,kind,mechanicId,serviceId,branchId,category,minRevenue,maxRevenue,minHours,maxHours,serviceMode,productPercent,servicePercent,hourlyRate,position:index};
  });
}
export function matchCommissionCriterion(criteria,{input,item,inventory,service,netRevenue,mechanic}){
  return [...(criteria||[])].filter(rule=>rule.active!==false).sort((a,b)=>b.priority-a.priority||a.position-b.position).find(rule=>
    (rule.kind==='any'||rule.kind===item.kind)&&(!rule.mechanicId||rule.mechanicId===mechanic?.id)&&(!rule.branchId||rule.branchId===(input.branchId||'main'))&&(!rule.serviceId||rule.serviceId===service?.id)&&(!rule.category||normalize(rule.category)===normalize(inventory?.category))&&
    (rule.minRevenue===null||rule.minRevenue===undefined||netRevenue>=rule.minRevenue)&&(rule.maxRevenue===null||rule.maxRevenue===undefined||netRevenue<=rule.maxRevenue)&&
    (rule.minHours===null||rule.minHours===undefined||(item.hours||0)>=rule.minHours)&&(rule.maxHours===null||rule.maxHours===undefined||(item.hours||0)<=rule.maxHours));
}
// Receita Federal / Serpro: manual-dv-cnpj.pdf. Numeric CPF and numeric/alphanumeric CNPJ.
const cleanDocument=raw=>String(raw||'').trim().toUpperCase().replace(/[.\s/-]/g,'');
export function validBrazilianDocument(raw){
 const value=cleanDocument(raw);
 if(!/^(?:\d{11}|[A-Z0-9]{12}\d{2})$/.test(value)||/^(\d)\1+$/.test(value))return false;
 const digit=base=>{let sum=0,weight=2;for(let i=base.length-1;i>=0;i--){sum+=(base.charCodeAt(i)-48)*weight++;if(value.length===14&&weight>9)weight=2;}const remainder=sum%11;return remainder<2?'0':String(11-remainder);};
 const base=value.slice(0,-2),one=digit(base);return value===base+one+digit(base+one);
}
export function validateSupplierDetails(input,existing,id){
  const document=cleanDocument(input.document);
  if(document&&!validBrazilianDocument(document))invalid('Informe um CPF/CNPJ válido ou deixe o documento em branco.');
  if(document&&existing.some(row=>row.id!==id&&row.document===document))invalid('Já existe um fornecedor com esse CPF/CNPJ.');
  let phone=String(input.phone||'').replace(/\D/g,'');if(phone.startsWith('55')&&phone.length>11)phone=phone.slice(2);
  if(phone&&!/^[1-9]\d{9,10}$/.test(phone))invalid('Informe o telefone com DDD, com 10 ou 11 dígitos.');
  const contactName=String(input.contactName||'').trim();if(contactName.length>150)invalid('Nome do contato muito longo.');
  return {document,phone:phone?'('+phone.slice(0,2)+') '+phone.slice(2,-4)+'-'+phone.slice(-4):'',contactName};
}

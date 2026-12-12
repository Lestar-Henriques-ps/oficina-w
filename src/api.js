export async function api(path, options = {}) {
  const {body,...rest} = options;
  const isForm = body instanceof FormData;
  const response = await fetch(path,{...rest,headers:{...(!isForm && body !== undefined ? {'Content-Type':'application/json'} : {}),...options.headers},...(body !== undefined ? {body:isForm ? body : typeof body === 'string' ? body : JSON.stringify(body)} : {})});
  const result = await response.json().catch(()=>({error:'O servidor não retornou uma resposta válida.'}));
  if(!response.ok) { if(response.status===401&&!path.startsWith('/api/auth/'))window.dispatchEvent(new Event('oficina-session-expired')); const error = new Error(result.error || result.message || 'Não foi possível concluir a operação.'); error.status=response.status; error.details=result.details; error.response=result; throw error; }
  return result;
}
export const money = value => new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(Number(value)||0);
export const formatDate = (value,withTime=false) => value ? new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',...(withTime?{timeStyle:'short'}:{}),timeZone:'America/Sao_Paulo'}).format(new Date(value.length===10?`${value}T12:00:00Z`:value)) : '—';
export const number = value => new Intl.NumberFormat('pt-BR',{maximumFractionDigits:3}).format(Number(value)||0);
export const today = () => new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo'}).format(new Date());

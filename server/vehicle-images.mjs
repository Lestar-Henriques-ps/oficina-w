import {DomainError} from './db.mjs';

// Public model illustrations only. Never search a customer's plate, name or document.
export function registerVehicleImageRoutes(app, store) {
  store.raw.exec('CREATE TABLE IF NOT EXISTS vehicle_model_images(model_key TEXT PRIMARY KEY,data TEXT NOT NULL,created_at INTEGER NOT NULL)');
  const clean=value=>String(value||'').replace(/<[^>]*>/g,'').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'").trim().slice(0,500);
  const normalize=value=>String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const tokens=value=>normalize(value).match(/[a-z0-9]+/g)||[];
  const makeTerms=value=>{
    const normalized=tokens(value).join(' ');
    if(['vw','volkswagen'].includes(normalized))return [['volkswagen'],['vw']];
    if(['gm','chevrolet','general motors'].includes(normalized))return [['chevrolet'],['gm'],['general','motors']];
    return [tokens(value)];
  };
  // Match complete consecutive terms, including meaningful model numbers. Joining
  // punctuation variants lets F-1000 match F1000 without allowing Gol to match Golf.
  const containsTerms=(haystack,terms)=>{
    const expected=terms.join('');if(!expected)return false;
    for(let start=0;start<haystack.length;start++){
      let candidate='';
      for(let end=start;end<haystack.length&&candidate.length<expected.length;end++){
        candidate+=haystack[end];if(candidate===expected)return true;
      }
    }
    return false;
  };
  const modelTerms=(value,brand)=>{
    const raw=normalize(value).slice(0,150).replace(/\b\d+[.,]\d+\b/g,' ');
    let parts=tokens(raw);
    for(const alias of brand)if(alias.length&&alias.every((term,index)=>parts[index]===term)){parts=parts.slice(alias.length);break;}
    // Engine, transmission, fuel and trailing years are specifications, not model identity.
    // Unrecognized trim words remain required: no illustration is preferable to a wrong model.
    const specification=/^(?:flex|gasolina|diesel|etanol|alcool|gnv|automatic[oa]|manual|cvt|dsg|mpi|mpfi|vvt|tsi|tdi|turbo|\d+(?:v|p|cv|hp)|[24]x[24])$/;
    return parts.filter((term,index)=>!specification.test(term)&&!(index>0&&/^(?:19|20)\d{2}$/.test(term)));
  };
  const allowedLicense=value=>/^(?:CC[ -]BY(?:[ -]SA)?[ -]+(?:1\.0|2\.[05]|3\.0|4\.0)(?:[ -]+(?:International|Unported))?|CC0(?:[ -]+1\.0)?(?:[ -]+Universal)?|Public domain(?:[ -]+mark(?:[ -]+1\.0)?)?)$/i.test(value);
  const safeUrl=(value,hosts)=>{try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&(!url.port||url.port==='443')&&hosts.includes(url.hostname)?url.href:null;}catch{return null;}};
  app.get('/api/vehicles/model-image', async(req,res,next)=>{
    try {
      const vehicle=store.get('vehicles',String(req.query.vehicleId||''));
      const make=String(vehicle.make||'').replace(/[^\p{L}\p{N} ]/gu,' ').trim().slice(0,60);
      const model=String(vehicle.model||'').replace(/[^\p{L}\p{N} ]/gu,' ').trim().slice(0,80);
      const brands=makeTerms(make),terms=modelTerms(vehicle.model,brands);
      if(!make||!model||!terms.length)return res.json({image:null,reason:'Cadastre marca e modelo para consultar uma imagem ilustrativa.'});
      const key=`v2:${normalize(`${make} ${model} ${vehicle.year||''}`)}`;
      const saved=store.raw.prepare('SELECT * FROM vehicle_model_images WHERE model_key=?').get(key);
      if(saved&&Date.now()-saved.created_at<7*86400000)return res.json({...JSON.parse(saved.data),cached:true});
      const query=new URLSearchParams({action:'query',format:'json',generator:'search',gsrsearch:`${make} ${terms.join(' ')} filetype:bitmap`,gsrnamespace:'6',gsrlimit:'8',prop:'imageinfo',iiprop:'url|extmetadata|mime',iiurlwidth:'640'});
      let payload;
      try{const response=await fetch(`https://commons.wikimedia.org/w/api.php?${query}`,{headers:{'User-Agent':'Oficina/1.0 (https://oficina-w.vercel.app; model illustrations)'},redirect:'error',signal:AbortSignal.timeout(8000)});if(!response.ok)throw new Error();const raw=await response.text();if(raw.length>500000)throw new Error();payload=JSON.parse(raw);if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error();}catch{return res.json({image:null,reason:'Imagem do modelo indisponível no momento.'});}
      const candidates=Object.values(payload.query?.pages||{}).sort((a,b)=>(a.index||0)-(b.index||0));
      let image=null;
      for(const page of candidates){
        const titleTokens=tokens(page.title);
        if(!brands.some(brand=>containsTerms(titleTokens,brand))||!containsTerms(titleTokens,terms))continue;
        const info=page.imageinfo?.[0],metadata=info?.extmetadata||{};
        if(!info||!['image/jpeg','image/png','image/webp'].includes(info.mime))continue;
        const license=clean(metadata.LicenseShortName?.value);
        if(!allowedLicense(license))continue;
        const url=safeUrl(info.thumburl||info.url,['upload.wikimedia.org','thumb.wikimedia.org']);
        const sourceUrl=safeUrl(info.descriptionurl,['commons.wikimedia.org']);
        if(!url||!sourceUrl)continue;
        image={url,sourceUrl,title:clean(page.title.replace(/^File:/,'')),author:clean(metadata.Artist?.value)||'Wikimedia Commons',license,illustrative:true};break;
      }
      const result={image,reason:image?null:'Não foi encontrada uma imagem ilustrativa adequada. Adicione uma foto do veículo.'};
      store.raw.prepare('INSERT INTO vehicle_model_images(model_key,data,created_at) VALUES(?,?,?) ON CONFLICT(model_key) DO UPDATE SET data=excluded.data,created_at=excluded.created_at').run(key,JSON.stringify(result),Date.now());
      res.json(result);
    }catch(error){next(error instanceof DomainError?error:new DomainError('Não foi possível consultar a imagem do modelo.',502));}
  });
}

import {useEffect,useState} from 'react';
import {Car,Clock3,ArrowUpRight} from 'lucide-react';
import {api,number,money,formatDate} from './api';
const references=new Map();
function useVehicleImage(vehicle,allowReference=true){
  const [reference,setReference]=useState(null),[broken,setBroken]=useState(false);
  useEffect(()=>{let active=true;setReference(null);setBroken(false);
    if(allowReference&&vehicle?.id&&!vehicle.imageIds?.length&&vehicle.make&&vehicle.model){
      const key=[vehicle.id,vehicle.make,vehicle.model,vehicle.color].join(':');let entry=references.get(key);
      if(!entry||Date.now()-entry.at>1800000){entry={at:Date.now(),promise:api('/api/vehicles/model-image?vehicleId='+encodeURIComponent(vehicle.id)).then(result=>result.image||null).catch(()=>null)};references.set(key,entry);}
      entry.promise.then(image=>{if(active)setReference(image);});
    }
    return()=>{active=false;};
  },[allowReference,vehicle?.id,vehicle?.make,vehicle?.model,vehicle?.color,vehicle?.imageIds?.[0]]);
  return {reference:vehicle?.imageIds?.length?vehicle.imageCredits:reference,broken,onError:()=>setBroken(true),src:vehicle?.imageIds?.length?'/api/attachments/'+vehicle.imageIds[0]+'/content':allowReference?reference?.url:null};
}
export function VehicleColor({value}){
  const colors={branco:'#f3f4f5',branca:'#f3f4f5',preto:'#20252c',preta:'#20252c',prata:'#b5bcc4',cinza:'#727e8b',vermelho:'#c4312e',vermelha:'#c4312e',azul:'#2864a9',verde:'#377550',amarelo:'#e5bc37',amarela:'#e5bc37',bege:'#ccb793',marrom:'#785541',laranja:'#da7030'};
  const key=String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  return value?<span className="vehicle-color"><i style={{background:colors[key]||'#adb5bd'}}/>{value}</span>:null;
}
export function OrderPreviewCard({order,vehicle,onOpen,allowReference=true}){
  const image=useVehicleImage(vehicle,allowReference),show=image.src&&!image.broken;
  return <article className="order-card order-preview-card"><button className="order-preview-open" onClick={onOpen} aria-label={'Abrir '+order.number+' de '+order.customerName}>
    <div className="order-card-top"><span>{order.number}</span><ArrowUpRight size={16}/></div>
    <div className="order-preview-body"><div className="order-preview-copy"><h3>{order.customerName}</h3><p>{order.vehicleLabel||'Veículo não informado'}</p><div className="order-identity">{order.plate&&<span className="plate">{order.plate}</span>}<VehicleColor value={vehicle?.color}/></div><div className="order-service">{order.items.filter(item=>item.kind==='service').map(item=>item.description).join(', ')||'Peças e materiais'}</div></div><div className="order-preview-photo">{show?<img src={image.src} alt={vehicle?.imageIds?.length&&!image.reference?.illustrative?'Foto do veículo':'Referência do modelo '+(vehicle?.model||'')} referrerPolicy="no-referrer" onError={image.onError}/>:<Car size={42}/>}<small>{vehicle?.imageIds?.length&&!image.reference?.illustrative?'Foto do veículo':'Modelo ilustrativo'}</small></div></div>
    <div className="order-card-bottom"><span><Clock3 size={13}/>{formatDate(order.createdAt)}</span><strong>{money(order.total)}</strong></div>
  </button>{show&&image.reference&&<a className="order-photo-credit" href={image.reference.sourceUrl} target="_blank" rel="noreferrer" title={'Imagem ilustrativa; cor e versão podem variar. '+image.reference.author+' · '+image.reference.license}>{image.reference.author} · {image.reference.license}</a>}</article>;
}
export default function VehicleVisual({vehicle,compact=false,allowReference=true}){
  const image=useVehicleImage(vehicle,allowReference);
  if(!vehicle)return null;
  return <div className={'vehicle-visual '+(compact?'compact':'')}><div className="vehicle-visual-image">{image.src&&!image.broken?<img src={image.src} referrerPolicy="no-referrer" alt={vehicle.imageIds?.length?'Foto de '+vehicle.make+' '+vehicle.model:'Imagem ilustrativa de '+vehicle.make+' '+vehicle.model} onError={image.onError}/>:<Car size={compact?24:46}/>}</div><div className="vehicle-visual-copy"><span className="plate">{vehicle.plate}</span><strong>{[vehicle.make,vehicle.model].filter(Boolean).join(' ')}</strong><VehicleColor value={vehicle.color}/><p>{[vehicle.year,vehicle.fuel,vehicle.km?number(vehicle.km)+' km':null].filter(Boolean).join(' · ')}</p>{allowReference&&image.reference&&image.src&&!image.broken&&<small>Imagem ilustrativa do modelo · a versão e a cor podem variar. <a href={image.reference.sourceUrl} target="_blank" rel="noreferrer">{image.reference.author} · {image.reference.license}</a></small>}</div></div>;
}

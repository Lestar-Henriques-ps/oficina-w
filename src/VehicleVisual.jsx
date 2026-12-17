import {useEffect,useState} from 'react';
import {Car} from 'lucide-react';
import {api,number} from './api';

export default function VehicleVisual({vehicle,compact=false,allowReference=true}){
  const [reference,setReference]=useState(null),[broken,setBroken]=useState(false);
  useEffect(()=>{let active=true;setReference(null);setBroken(false);if(allowReference&&vehicle?.id&&!vehicle.imageIds?.length&&vehicle.make&&vehicle.model)api(`/api/vehicles/model-image?vehicleId=${encodeURIComponent(vehicle.id)}`).then(result=>{if(active)setReference(result.image);}).catch(()=>{});return()=>{active=false;};},[allowReference,vehicle?.id,vehicle?.make,vehicle?.model,vehicle?.imageIds?.[0]]);
  if(!vehicle)return null;
  const image=vehicle.imageIds?.length?`/api/attachments/${vehicle.imageIds[0]}/content`:allowReference?reference?.url:null;
  return <div className={`vehicle-visual ${compact?'compact':''}`}><div className="vehicle-visual-image">{image&&!broken?<img src={image} referrerPolicy="no-referrer" alt={vehicle.imageIds?.length?`Foto de ${vehicle.make} ${vehicle.model}`:`Imagem ilustrativa de ${vehicle.make} ${vehicle.model}`} onError={()=>setBroken(true)}/>:<Car size={compact?24:46}/>}</div><div className="vehicle-visual-copy"><span className="plate">{vehicle.plate}</span><strong>{[vehicle.make,vehicle.model].filter(Boolean).join(' ')}</strong><p>{[vehicle.year,vehicle.color,vehicle.fuel,vehicle.km?`${number(vehicle.km)} km`:null].filter(Boolean).join(' · ')}</p>{allowReference&&reference&&!vehicle.imageIds?.length&&image&&!broken&&<small>Imagem ilustrativa do modelo · a versão e a cor podem variar. <a href={reference.sourceUrl} target="_blank" rel="noreferrer">{reference.author} · {reference.license}</a></small>}</div></div>;
}

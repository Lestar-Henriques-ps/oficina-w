import {useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {BookOpen,BriefcaseBusiness,ChevronDown,ChevronRight,PanelLeftClose,PanelLeftOpen,Settings2,X} from 'lucide-react';

const GROUPS=[
  {id:'principal',label:'Principal',keys:['chat','agents','dashboard','quotes','orders','floor','checklists','inventory','customers','workbooks']},
  {id:'gestao',label:'Gestão',icon:BriefcaseBusiness,keys:['purchases','records','pos','invoices','reports','productivity','storefront']},
  {id:'cadastros',label:'Cadastros',icon:BookOpen,keys:['team','services','suppliers','catalog','labels','customFields','branches']},
  {id:'configuracoes',label:'Configurações',icon:Settings2,keys:['users','api','backups','integrations','readiness','activity','settings']}
];
export default function SidebarNavigation({items,page,navigate,collapsed,setCollapsed,mobile,isMobile,setMobile,canOpenPage,ordersCount,lowStockCount,user}){
  const key='oficina-nav-groups-'+(user?.id||'owner');
  const [groups,setGroups]=useState(()=>{try{return {...{gestao:true,cadastros:false,configuracoes:false},...JSON.parse(localStorage.getItem(key)||'{}')};}catch{return{gestao:true,cadastros:false,configuracoes:false};}});
  const [flyout,setFlyout]=useState(null),popup=useRef(null),groupTrigger=useRef(null);
  const rail=collapsed&&!isMobile;
  useEffect(()=>{localStorage.setItem(key,JSON.stringify(groups));},[groups,key]);
  useEffect(()=>{setFlyout(null);},[page,collapsed,mobile]);
  useEffect(()=>{if(!flyout)return;const outside=event=>{if(!popup.current?.contains(event.target)&&!groupTrigger.current?.contains(event.target))setFlyout(null);};const escape=event=>{if(event.key==='Escape'){setFlyout(null);groupTrigger.current?.focus();}};document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);const close=()=>setFlyout(null);window.addEventListener('resize',close);return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);window.removeEventListener('resize',close);};},[flyout]);
  const item=([id,label,Icon],inside=false)=><button title={rail&&!inside?label:undefined} key={id} className={'nav-item '+(page===id?'active':'')} aria-label={label} aria-current={page===id?'page':undefined} onClick={()=>{navigate(id);setFlyout(null);}}><Icon size={19}/><span>{label}</span>{id==='orders'&&ordersCount>0&&<b>{ordersCount}</b>}{id==='inventory'&&lowStockCount>0&&<i className="nav-dot"/>}</button>;
  const visibleGroups=GROUPS.map(group=>({...group,items:group.keys.map(key=>items.find(row=>row[0]===key)).filter(row=>row&&canOpenPage(row[0]))})).filter(group=>group.items.length);
  function toggle(group,event){
    if(!rail)return setGroups(prior=>({...prior,[group.id]:!prior[group.id]}));
    groupTrigger.current=event.currentTarget;const rect=event.currentTarget.getBoundingClientRect();
    setFlyout(prior=>prior?.id===group.id?null:{...group,left:rect.right+14,top:Math.max(82,Math.min(rect.top,window.innerHeight-Math.min(group.items.length*42+60,480)-16))});
  }
  return <><div className={'mobile-scrim '+(mobile?'show':'')} onClick={()=>setMobile(false)}/><aside className={'sidebar '+(mobile?'mobile-open':'')} inert={isMobile&&!mobile?true:undefined} aria-hidden={isMobile&&!mobile?true:undefined}><nav aria-label="Navegação principal">
  {visibleGroups.map(group=><section className={'nav-section nav-section-'+group.id} key={group.id}>{group.id==='principal'?<div className="nav-label">PRINCIPAL</div>:<button className={'nav-section-toggle '+(group.items.some(row=>row[0]===page)?'has-current':'')} aria-label={rail?'Abrir seção '+group.label:(groups[group.id]?'Recolher seção ':'Expandir seção ')+group.label} aria-expanded={rail?flyout?.id===group.id:!!groups[group.id]} onClick={event=>toggle(group,event)} title={rail?group.label:undefined}>{rail?<group.icon size={19}/>:<><span>{group.label}</span><small>{group.items.length}</small>{groups[group.id]?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</>}</button>}{(group.id==='principal'||groups[group.id])&&<div className="nav-section-items">{group.items.map(row=>item(row))}</div>}</section>)}
  </nav><div className="sidebar-bottom"><button className="sidebar-collapse" aria-label={rail?'Expandir menu':'Recolher menu'} title={rail?'Expandir menu':'Recolher menu'} onClick={()=>isMobile?setMobile(false):setCollapsed(!collapsed)}>{rail?<PanelLeftOpen size={19}/>:<PanelLeftClose size={19}/>}<span>{rail?'Expandir menu':'Recolher menu'}</span></button></div></aside>
  {flyout&&createPortal(<div ref={popup} className="nav-flyout" style={{left:flyout.left,top:flyout.top}} role="dialog" aria-label={'Seção '+flyout.label}><header><strong>{flyout.label}</strong><button type="button" className="icon-btn" aria-label="Fechar seção" onClick={()=>{setFlyout(null);groupTrigger.current?.focus();}}><X size={16}/></button></header>{flyout.items.map(row=>item(row,true))}</div>,document.body)}</>;
}

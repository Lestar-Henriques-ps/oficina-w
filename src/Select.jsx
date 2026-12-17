import {Children,Fragment,isValidElement,useEffect,useLayoutEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Check,ChevronDown,Search} from 'lucide-react';

function flatten(children){
  return Children.toArray(children).flatMap(child=>!isValidElement(child)?[]:child.type===Fragment||child.type==='optgroup'?flatten(child.props.children):[{value:String(child.props.value??''),label:child.props.children,disabled:child.props.disabled===true}]);
}
export default function Select({children,value='',onChange,disabled=false,id,name,className='',searchable=false,...rest}){
  const options=flatten(children),selected=options.find(option=>option.value===String(value));
  const generated=useId(),listId=id? id+'-options':generated;
  const trigger=useRef(null),popup=useRef(null),search=useRef(null),typeahead=useRef('');
  const [open,setOpen]=useState(false),[active,setActive]=useState(0),[query,setQuery]=useState(''),[position,setPosition]=useState({});
  const filtered=options.filter(option=>String(option.label).toLocaleLowerCase('pt-BR').includes(query.toLocaleLowerCase('pt-BR')));
  function close(focus=false){setOpen(false);setQuery('');if(focus)trigger.current?.focus();}
  function choose(option){if(option.disabled)return;onChange?.({target:{value:option.value,name},currentTarget:{value:option.value,name}});close(true);}
  function show(){if(disabled)return;setQuery('');setActive(Math.max(0,options.findIndex(option=>option.value===String(value))));setOpen(true);}
  useLayoutEffect(()=>{
    if(!open)return;
    const move=()=>{const box=trigger.current?.getBoundingClientRect();if(!box)return;const above=Math.max(0,box.top-8),below=Math.max(0,window.innerHeight-box.bottom-8),up=below<200&&above>below;const height=Math.min(310,Math.max(80,up?above:below)),width=Math.min(Math.max(box.width,220),window.innerWidth-16),actual=Math.min(height,(searchable?48:0)+filtered.length*40+12);setPosition({position:'fixed',left:Math.max(8,Math.min(box.left,window.innerWidth-width-8)),width,maxHeight:height,top:Math.max(8,Math.min(up?box.top-actual-6:box.bottom+6,window.innerHeight-actual-8))});};
    move();const outside=event=>{if(!trigger.current?.contains(event.target)&&!popup.current?.contains(event.target))close();};
    document.addEventListener('pointerdown',outside);window.addEventListener('resize',move);window.addEventListener('scroll',move,true);
    if(searchable)search.current?.focus({preventScroll:true});
    return()=>{document.removeEventListener('pointerdown',outside);window.removeEventListener('resize',move);window.removeEventListener('scroll',move,true);};
  },[open,searchable]);
  useEffect(()=>{if(!open)return;const container=popup.current,option=container?.querySelector('[data-active="true"]');if(!container||!option)return;const relative=option.getBoundingClientRect().top-container.getBoundingClientRect().top;if(relative<0)container.scrollTop+=relative;else if(relative+option.offsetHeight>container.clientHeight)container.scrollTop+=relative+option.offsetHeight-container.clientHeight;},[active,open,position.top]);
  function keyboard(event){
    if(event.key==='Escape'){event.preventDefault();close(true);return;}
    if(event.key==='Tab'){close();return;}
    if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();if(!open){show();return;}
      const direction=event.key==='ArrowUp'?-1:1;let next=event.key==='Home'?0:event.key==='End'?filtered.length-1:(active+direction+filtered.length)%filtered.length;
      for(let attempt=0;attempt<filtered.length&&filtered[next]?.disabled;attempt++)next=(next+direction+filtered.length)%filtered.length;
      setActive(next);return;
    }
    if(event.key==='Enter'||event.key===' '&&event.target===trigger.current){event.preventDefault();if(open&&filtered[active])choose(filtered[active]);else show();return;}
    if(!searchable&&event.key.length===1&&!event.ctrlKey&&!event.metaKey){typeahead.current+=event.key.toLowerCase();const match=options.findIndex(option=>!option.disabled&&String(option.label).toLowerCase().startsWith(typeahead.current));if(match>=0){if(!open)show();setActive(match);}setTimeout(()=>{typeahead.current='';},600);}
  }
  const label=rest['aria-label']||name||'Selecionar opção';
  return <span className={'of-select '+className}><button type="button" ref={trigger} id={id} className="of-select-trigger" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open?listId:undefined} aria-activedescendant={open?listId+'-'+active:undefined} disabled={disabled} onClick={()=>open?close():show()} onKeyDown={keyboard}><span>{selected?.label||'Selecionar'}</span><ChevronDown size={16}/></button>{name&&<input type="hidden" name={name} value={value}/>}
  {open&&createPortal(<div ref={popup} className="of-select-popup" style={{...position,visibility:position.top===undefined?'hidden':undefined}} onKeyDown={keyboard}>{searchable&&<label className="of-select-search"><Search size={15}/><input ref={search} value={query} aria-label={'Buscar em '+label} onChange={event=>{setQuery(event.target.value);setActive(0);}}/></label>}<div id={listId} role="listbox" aria-label={label}>{filtered.map((option,index)=><button id={listId+'-'+index} type="button" role="option" key={option.value} aria-selected={option.value===String(value)} aria-disabled={option.disabled||undefined} disabled={option.disabled} data-active={active===index} tabIndex={-1} onPointerMove={()=>setActive(index)} onClick={()=>choose(option)}><span>{option.label}</span>{option.value===String(value)&&<Check size={15}/>}</button>)}{!filtered.length&&<p>Nenhuma opção encontrada.</p>}</div></div>,trigger.current?.closest('dialog')||document.body)}</span>;
}

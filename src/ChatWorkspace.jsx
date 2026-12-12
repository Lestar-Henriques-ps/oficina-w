import { ArrowUpRight, Package, Settings2, Wallet, Wrench } from 'lucide-react';
import AssistantPanel from './AssistantPanel.jsx';
import { money } from './api';

export default function ChatWorkspace({ data, reload, notify, onNavigate, initialMessage, onConsumed }) {
  const orders = data.orders || [];
  const active = orders.filter(order => order.status !== 'completed').length;
  const shortages = data.inventory.filter(item => (item.availableQuantity ?? item.quantity) <= item.minQuantity).length;
  const commissions = data.commissions?.total ?? 0;
  return <div className="chat-workspace"><div className="chat-context-bar"><div className="chat-workspace-title"><span className="eyebrow">CENTRAL DE ATENDIMENTO</span><h1>Oficina</h1></div><div className="chat-mini-metrics"><button onClick={() => onNavigate('orders')}><Wrench size={16}/><span><strong>{active}</strong> OS abertas</span><ArrowUpRight size={12}/></button><button onClick={() => onNavigate('inventory')}><Package size={16}/><span><strong>{shortages}</strong> alertas de estoque</span><ArrowUpRight size={12}/></button><button title="Comissões previstas nas ordens abertas e a pagar nas concluídas" onClick={() => onNavigate('team')}><Wallet size={16}/><span><strong>{money(commissions)}</strong> em comissões</span><ArrowUpRight size={12}/></button></div><button className="icon-btn" aria-label="Configurar regras do atendimento" title="Regras do atendimento" onClick={() => onNavigate('team')}><Settings2 size={18}/></button></div>
    <AssistantPanel embedded open data={data} reload={reload} notify={notify} onNavigate={onNavigate} initialMessage={initialMessage} onConsumed={onConsumed}/>
  </div>;
}

import { useEffect, useState } from 'react';
import { AlertCircle, Download, Loader2 } from 'lucide-react';
import { api } from './api';
import ConversationResult from './ConversationResults.jsx';

export default function OrderFinancials({ order, onNavigate, onAsk }) {
  const [result, setResult] = useState(null), [error, setError] = useState('');
  useEffect(() => { let alive = true; setResult(null); setError(''); api(`/api/orders/${order.id}/summary`).then(value => { if (alive) setResult(value); }).catch(cause => { if (alive) setError(cause.message); }); return () => { alive = false; }; }, [order.id, order.updatedAt]);
  return <div className="order-financials">{error ? <p className="form-error" role="alert"><AlertCircle size={16}/>{error}</p> : result ? <><ConversationResult result={result} onNavigate={onNavigate} onAsk={onAsk}/><a className="text-btn" href={`/api/orders/${order.id}/pdf?internal=1`} target="_blank" rel="noreferrer"><Download size={14}/>Relatório interno com custos e comissões</a></> : <p className="muted"><Loader2 size={15} className="spin"/>Calculando resumo da OS…</p>}</div>;
}

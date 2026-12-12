import { CheckCircle2, Clock3, Download, ExternalLink, Package, Phone, ShieldCheck, Truck, Wrench } from 'lucide-react';
import { money, number, formatDate } from './api';

export function SupplierResearch({ research }) {
  if (!research) return null;
  return <section className="conversation-research"><div className="result-label"><ExternalLink size={14}/>Pesquisa de fornecedores na web</div><p className="research-text">{research.content}</p>{research.sources?.length > 0 && <div className="research-sources">{research.sources.map((source, index) => /^https?:\/\//i.test(source.url || '') && <a key={`${source.url}-${index}`} href={source.url} target="_blank" rel="noreferrer">{source.title || `Fonte ${index + 1}`}<ExternalLink size={12}/></a>)}</div>}<small>Consulta em {formatDate(research.queriedAt, true)}. Confira aplicação, preço e disponibilidade antes da compra.</small></section>;
}

export function SupplierOptions({ options, productName, onAsk, orderNumber }) {
  const rows = Array.isArray(options) ? options : options?.options || [];
  if (!rows.length) return null;
  return <section className="conversation-suppliers"><div className="result-label"><Truck size={15}/>{productName ? `Reposição · ${productName}` : 'Opções de fornecedores'}</div><div className="supplier-option-grid">{rows.slice(0, 3).map((offer, index) => <div className="supplier-option" key={offer.id || offer.offerId || index}><span className="supplier-rank">{index + 1}ª opção</span><h4>{offer.supplierName || offer.supplier?.name || offer.name || 'Fornecedor cadastrado'}</h4><p>{offer.productName || offer.description || productName}</p><strong className="supplier-price">{money(offer.totalCost ?? offer.totalPrice ?? offer.unitPrice)}</strong><small>{(offer.totalCost != null || offer.totalPrice != null) ? 'Custo total da quantidade solicitada' : 'Preço unitário da oferta'}</small><div className="supplier-option-facts"><span><Clock3 size={12}/>{offer.deliveryDays === 0 ? 'Mesmo dia' : `${number(offer.deliveryDays)} dia(s)`}</span><span>Frete {money(offer.shippingCost)}</span></div>{offer.compatibility && <p className="offer-compatibility">{offer.compatibility}</p>}{offer.checkedAt && <small>Consultado em {formatDate(offer.checkedAt)}{offer.stale ? ' · preço antigo, confirme' : ''}</small>}<small>{offer.stockConfirmed ? 'Disponibilidade informada na cotação' : 'Disponibilidade a confirmar'}</small><button type="button" className="wa-button wa-button-secondary" onClick={() => onAsk?.(`Solicitar peça ${productName || offer.productName}; fornecedor ${offer.supplierName || offer.supplier?.name || offer.name}; quantidade ${offer.quantity || options?.query?.quantity || 1}${orderNumber ? `; OS ${orderNumber}` : ''}`)}><Phone size={13}/>Preparar pedido</button></div>)}</div></section>;
}

export function SupplierRequest({ request }) {
  if (!request) return null;
  const message = request.content || request.message || request.text || request.draft || '';
  const url = request.whatsappUrl || request.url;
  const safeUrl = typeof url === 'string' && /^https:\/\/(?:wa\.me|api\.whatsapp\.com)\//.test(url) ? url : null;
  return <section className="conversation-request"><div className="result-label"><Truck size={15}/>Pedido preparado · {request.supplierName || request.supplier?.name}</div><p className="request-copy">{message}</p>{safeUrl && <a className="wa-button wa-button-primary" href={safeUrl} target="_blank" rel="noreferrer"><Phone size={15}/>Revisar no WhatsApp<ExternalLink size={13}/></a>}<small>Mensagem preparada. O envio acontece quando você confirmar no WhatsApp.</small></section>;
}

export default function ConversationResult({ result, onNavigate, onAsk }) {
  if (!result) return null;
  const order = result.order || {};
  const summary = result.summary || result.financialSummary || {};
  const shortages = result.shortages || [];
  const stock = Array.isArray(result.stock) ? result.stock : result.stock?.items || [];
  return <section className="conversation-result"><div className="order-result-header"><div><span className="result-label"><CheckCircle2 size={15}/>Atendimento organizado</span><h3>{order.number || 'Resumo da ordem de serviço'}</h3><p>{order.customerName}{order.plate && ` · ${order.plate}`}</p></div><span className="order-result-icon"><Wrench size={23}/></span></div>
    <div className="order-result-metrics"><div><span>Valor da OS</span><strong>{money(summary.revenue ?? order.total)}</strong></div><div><span>Custo das peças</span><strong>{money(summary.partsCost)}</strong></div><div><span>Comissões</span><strong>{money(summary.totalCommission)}</strong></div><div className="result-contribution"><span>Contribuição da oficina</span><strong>{money(summary.grossContribution)}</strong><small>{number(summary.grossContributionPercent)}% do valor da OS</small></div></div>
    <div className="order-result-detail"><span><Wrench size={14}/>{summary.mechanicName || order.mechanicName || 'Mecânico não informado'}</span><span><Package size={14}/>{shortages.length ? `${shortages.length} peça(s) precisam de reposição` : 'Disponibilidade de peças verificada'}</span></div>
    {(Number(summary.productCommission) > 0 || Number(summary.serviceCommission) > 0 || Number(summary.hourCommission) > 0) && <dl className="commission-breakdown"><div><dt>Comissão por produtos</dt><dd>{money(summary.productCommission)}</dd></div><div><dt>Comissão por serviços</dt><dd>{money(summary.serviceCommission)}</dd></div><div><dt>Comissão por horas</dt><dd>{money(summary.hourCommission)}</dd></div></dl>}
    {stock.length > 0 && <details className="result-stock"><summary>Conferir peças e disponibilidade</summary>{stock.map((item, index) => <div key={item.inventoryId || index}><strong>{item.name || item.description || item.productName}</strong><span>{number(item.required ?? item.quantity)} necessário(s) · {number(item.available ?? item.availableQuantity)} disponível(is)</span></div>)}</details>}
    <p className="result-note"><ShieldCheck size={13}/>Contribuição estimada após peças e comissões, antes de impostos e despesas da oficina.</p>
    {summary.warnings?.length > 0 && <div className="result-warnings">{summary.warnings.map((warning, index) => <p key={index}>{typeof warning === 'string' ? warning : warning.message}</p>)}</div>}
    <div className="order-result-actions">{result.pdfUrl && /^\/api\/orders\/[^/]+\/pdf(?:\?.*)?$/.test(result.pdfUrl) && <a className="wa-button wa-button-primary" href={result.pdfUrl} target="_blank" rel="noreferrer"><Download size={15}/>Baixar OS em PDF</a>}<button type="button" className="wa-button wa-button-secondary" onClick={() => onNavigate?.('orders')}>Ver ordens de serviço</button></div>
    {shortages.map((shortage, index) => <div className="shortage-block" key={shortage.inventoryId || index}><p><Package size={14}/><strong>{shortage.name || shortage.description || shortage.productName}</strong> · faltam {number(shortage.shortage ?? shortage.missing ?? shortage.missingQuantity ?? shortage.quantity)}</p>{(shortage.options?.length || shortage.supplierOptions?.length || shortage.supplierOptions?.options?.length) ? <SupplierOptions options={shortage.options || shortage.supplierOptions} productName={shortage.name || shortage.productName || shortage.description} orderNumber={order.number} onAsk={onAsk}/> : <small>Nenhuma oferta compatível cadastrada. Cadastre ofertas ou ative a pesquisa na web nas configurações da IA.</small>}</div>)}
    <SupplierResearch research={result.supplierResearch}/>
  </section>;
}

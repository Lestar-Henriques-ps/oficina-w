import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, Check, CheckCircle2, ChevronDown, Circle, CircleAlert, ClipboardCheck, LoaderCircle, Mic, MicOff, Sparkles, Square, Volume2, X, ImagePlus, Wrench, Settings2 } from 'lucide-react';
import { api, money, formatDate } from './api';
import './assistant.css';
import ConversationResult, { SupplierOptions, SupplierRequest, SupplierResearch } from './ConversationResults.jsx';

const VIEW_LABELS = {agents:'Agentes',account:'Minha Conta',readiness:'Checklist de implantação', purchases:'Compras', records:'Financeiro', pos:'PDV e caixa', reports:'Relatórios', branches:'Filiais', floor:'Pista', checklists:'Checklists', productivity:'Produtividade', catalog:'Catálogo', labels:'Etiquetas', customFields:'Campos personalizados', storefront:'Loja', chat: 'Conversa', team: 'Equipe e comissões', suppliers: 'Fornecedores', services: 'Serviços', settings: 'Configurações', dashboard: 'Visão geral', quotes: 'Orçamentos', orders: 'Ordens de serviço', inventory: 'Estoque', workbooks: 'Planilhas', customers: 'Clientes', invoices: 'Notas fiscais', integrations: 'Integrações', activity: 'Atividades' };
const PROVIDER_LABELS = { local: 'Comandos locais', openai: 'OpenAI', ollama: 'Ollama', compatible: 'API compatível' };
const STATUS_LABELS = { draft: 'Rascunho', awaiting_approval: 'Aguardando aprovação', approved: 'Aprovado', converted: 'Convertido em OS', waiting: 'Na fila', in_progress: 'Em execução', completed: 'Concluída' };
const SUGGESTIONS = [{ label: 'Como está a oficina?', prompt: 'resumo do dia', detail: 'Veja um resumo da operação' }, { label: 'O que precisa de reposição?', prompt: 'estoque baixo', detail: 'Consulte os itens no estoque mínimo' }, { label: 'Quais são as ordens abertas?', prompt: 'listar ordens', detail: 'Acompanhe as ordens de serviço' }];
const freshId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function inlineText(text) {
  return String(text).split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => part.startsWith('**') && part.endsWith('**') ? <strong key={index}>{part.slice(2, -2)}</strong> : part.startsWith('`') && part.endsWith('`') ? <code key={index}>{part.slice(1, -1)}</code> : part);
}

function MessageText({ content }) {
  const lines = String(content || '').replace(/\r/g, '').split('\n');
  const blocks = [];
  let list = []; let paragraph = []; let code = []; let inCode = false;
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={`p-${blocks.length}`}>{paragraph.map((line, index) => <span key={index}>{index > 0 && <br />}{inlineText(line)}</span>)}</p>); paragraph = []; } };
  const flushList = () => { if (list.length) { blocks.push(<ul key={`ul-${blocks.length}`}>{list.map((line, index) => <li key={index}>{inlineText(line)}</li>)}</ul>); list = []; } };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushParagraph(); flushList();
      if (inCode) { blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>); code = []; }
      inCode = !inCode; continue;
    }
    if (inCode) { code.push(line); continue; }
    if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) { flushParagraph(); list.push(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')); continue; }
    flushList();
    if (!line.trim()) { flushParagraph(); continue; }
    if (/^#{1,4}\s/.test(line)) { flushParagraph(); blocks.push(<p className="wa-message-heading" key={`h-${blocks.length}`}>{inlineText(line.replace(/^#{1,4}\s+/, ''))}</p>); continue; }
    paragraph.push(line);
  }
  flushParagraph(); flushList();
  if (code.length) blocks.push(<pre key="unfinished-code"><code>{code.join('\n')}</code></pre>);
  return <div className="wa-message-text">{blocks}</div>;
}

function timestamp(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return <time dateTime={value} title={formatDate(value, true)}>{new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(new Date(value))}</time>;
}

function ProposalDetails({ proposal, data }) {
  const payload = proposal.payload || {};
  const fields = [];
  let items;
  const add = (label, value) => { if (value !== undefined && value !== null && value !== '') fields.push([label, value]); };
  if (proposal.kind === 'create_customer') {
    add('Nome', payload.name); add('Telefone', payload.phone); add('E-mail', payload.email); add('CPF / CNPJ', payload.document);
  } else if (proposal.kind === 'add_inventory') {
    add('Item', payload.name); add('Código', payload.sku); add('Quantidade', `${payload.quantity} ${payload.unit || 'un'}`); add('Estoque mínimo', payload.minQuantity); add('Custo unitário', money(payload.cost)); add('Preço de venda', money(payload.salePrice));
  } else if (proposal.kind === 'create_service_intake') {
    add('Cliente', payload.customer?.name || data?.customers?.find(row => row.id === payload.customer?.id)?.name);
    add('Veículo', payload.vehicle?.plate || data?.vehicles?.find(row => row.id === payload.vehicle?.id)?.plate);
    add('Mecânico', payload.mechanic?.name || data?.mechanics?.find(row => row.id === payload.mechanic?.id)?.name);
    items = payload.items || [];
    add('Total', money(items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unitPrice), 0) - Number(payload.discount || 0)));
  } else if (proposal.kind === 'receive_stock') {
    add('Peça', data?.inventory?.find(row => row.id === payload.inventoryId)?.name); add('Quantidade recebida', payload.quantity); if (payload.unitCost != null) add('Custo unitário', money(payload.unitCost));
  } else if (proposal.kind === 'assign_mechanic') {
    add('OS', data?.orders?.find(row => row.id === payload.targetId)?.number); add('Mecânico', data?.mechanics?.find(row => row.id === payload.mechanicId)?.name);
  } else if (proposal.kind === 'create_quote') {
    const customer = data?.customers?.find((row) => row.id === payload.customerId);
    const vehicle = data?.vehicles?.find((row) => row.id === payload.vehicleId);
    add('Cliente', customer?.name || 'Cliente selecionado');
    if (vehicle) add('Veículo', [vehicle.make, vehicle.model, vehicle.plate].filter(Boolean).join(' · '));
    items = payload.items || [];
    add('Total', money(items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unitPrice), 0)));
    add('Observações', payload.notes);
  } else {
    const collection = proposal.kind.endsWith('_quote') ? data?.quotes : data?.orders;
    const record = collection?.find((row) => row.id === payload.targetId);
    if (record) {
      add(proposal.kind.endsWith('_quote') ? 'Orçamento' : 'Ordem de serviço', record.number);
      add('Cliente', record.customerName || data?.customers?.find((row) => row.id === record.customerId)?.name);
      add('Veículo', [record.vehicleLabel, record.plate].filter(Boolean).join(' · '));
      add('Etapa atual', STATUS_LABELS[record.status] || record.status);
      if (record.total !== undefined) add('Total da OS / orçamento', money(record.total));
      if (proposal.kind === 'prepare_invoice') items = (record.items || []).filter((item) => item.kind === 'service');
    }
  }
  if (!fields.length && !items?.length) return null;
  return <details className="wa-proposal-details" open>
    <summary>Conferir dados <ChevronDown size={14} /></summary>
    <dl>{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{String(value)}</dd></div>)}</dl>
    {items?.length > 0 && <div className="wa-proposal-items" aria-label="Itens da proposta">{items.map((item, index) => <div key={index}><div><strong>{item.description}</strong><span>{item.kind === 'part' ? 'Peça' : 'Serviço'} · {item.quantity} × {money(item.unitPrice)}</span></div><b>{money(Number(item.quantity) * Number(item.unitPrice))}</b></div>)}</div>}
  </details>;
}

function ProposalCard({ proposal, data, busy, onAction }) {
  const expired = proposal.status === 'pending' && Date.parse(proposal.expiresAt) < Date.now();
  const pending = proposal.status === 'pending' && !expired;
  const confirmed = proposal.status === 'confirmed';
  const status = confirmed ? 'Confirmada' : proposal.status === 'cancelled' ? 'Cancelada' : expired ? 'Expirada' : proposal.status === 'stale' ? 'Dados atualizados' : pending ? 'Aguardando sua confirmação' : 'Encerrada';
  return <section className={`wa-proposal ${confirmed ? 'is-confirmed' : ''}`} aria-label={`Proposta: ${proposal.title}`}>
    <div className="wa-proposal-label">{confirmed ? <CheckCircle2 size={15} /> : <ClipboardCheck size={15} />}<span>{status}</span></div>
    <h4>{proposal.title}</h4>
    <p>{proposal.summary}</p>
    <ProposalDetails proposal={proposal} data={data} />
    {pending && <div className="wa-proposal-actions">
      <button type="button" className="wa-button wa-button-primary" disabled={Boolean(busy)} onClick={() => onAction(proposal, 'confirm')}>{busy === `${proposal.id}:confirm` ? <LoaderCircle size={15} className="wa-spin" /> : <Check size={15} />}Confirmar</button>
      <button type="button" className="wa-button wa-button-secondary" disabled={Boolean(busy)} onClick={() => onAction(proposal, 'cancel')}>{busy === `${proposal.id}:cancel` && <LoaderCircle size={14} className="wa-spin" />}Cancelar</button>
    </div>}
    {(expired || proposal.status === 'stale') && <p className="wa-proposal-footnote">Faça o pedido novamente para revisar os dados atuais.</p>}
    {confirmed && <p className="wa-proposal-footnote"><CheckCircle2 size={13} /> Alteração registrada na central.</p>}
  </section>;
}

export default function AssistantPanel({ open, onClose, data, reload, notify, onNavigate, initialMessage, onConsumed, embedded = false }) {
  const [messages, setMessages] = useState(() => data?.chatMessages || []);
  const [proposals, setProposals] = useState(() => Object.fromEntries((data?.proposals || []).map((proposal) => [proposal.id, proposal])));
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [voiceAutoSend, setVoiceAutoSend] = useState(() => data.account?.preferences?.voiceAutoSend ?? localStorage.getItem('oficina-voice-send') === 'true');
  const uploadRef = useRef(null);
  const pendingRequest = useRef(null);
  useEffect(()=>{if(data.account?.preferences?.voiceAutoSend!==undefined)setVoiceAutoSend(data.account.preferences.voiceAutoSend);},[data.account?.preferences?.voiceAutoSend]);
  const [sending, setSending] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyReady, setHistoryReady] = useState(false);
  const [problem, setProblem] = useState('');
  const [activeAction, setActiveAction] = useState('');
  const [listening, setListening] = useState(false);
  const [voiceHint, setVoiceHint] = useState('');
  const [speakingId, setSpeakingId] = useState('');
  const [navigated, setNavigated] = useState(new Set());
  const [showScrollButton, setShowScrollButton] = useState(false);
  const panelRef = useRef(null);
  const textareaRef = useRef(null);
  const threadRef = useRef(null);
  const recognitionRef = useRef(null);
  const mounted = useRef(false);
  const sendingRef = useRef(false);
  const historySequence = useRef(0);
  const consumedInitial = useRef(null);
  const voiceStarting = useRef(false);
  const voiceDraft = useRef('');
  const speechOwned = useRef(false);
  const autoScroll = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const ai = data?.settings?.ai || { provider: 'local' };
  const localMode = !ai.provider || ai.provider === 'local';
  const hasSpeech = typeof window !== 'undefined' && ('speechSynthesis' in window);
  const firstProposalMessages = useMemo(() => {
    const first = new Map();
    for (const message of messages) {
      const proposalId = message.meta?.proposalId;
      if (proposalId && !first.has(proposalId)) first.set(proposalId, message.id);
    }
    return first;
  }, [messages]);
  const linkedProposals = new Set(firstProposalMessages.keys());
  const orphanProposals = Object.values(proposals).filter((proposal) => proposal.status === 'pending' && !linkedProposals.has(proposal.id));

  const stopVoice = useCallback(() => {
    voiceStarting.current = false;
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (recognition) {
      recognition.onstart = null; recognition.onend = null; recognition.onresult = null; recognition.onerror = null;
      try { recognition.stop(); } catch { /* It may already have stopped. */ }
    }
    setListening(false);
  }, []);

  const stopSpeech = useCallback(() => {
    if (speechOwned.current && typeof window !== 'undefined') window.speechSynthesis?.cancel();
    speechOwned.current = false;
    setSpeakingId('');
  }, []);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; recognitionRef.current?.abort(); if (speechOwned.current) window.speechSynthesis?.cancel(); }; }, []);

  const loadHistory = useCallback(async ({ silent = false } = {}) => {
    const sequence = ++historySequence.current;
    if (!silent) { setHistoryLoading(true); setHistoryReady(false); }
    try {
      const result = await api('/api/chat');
      if (!mounted.current || sequence !== historySequence.current) return;
      setMessages(Array.isArray(result.messages) ? result.messages : []);
      setProposals((previous) => {
        const next = Object.fromEntries(Object.entries(previous).map(([id, proposal]) => [id, proposal.status === 'pending' ? { ...proposal, status: 'closed' } : proposal]));
        for (const proposal of result.proposals || []) next[proposal.id] = proposal;
        for (const message of result.messages || []) if (message.meta?.proposalId && message.meta?.actionStatus && next[message.meta.proposalId]) next[message.meta.proposalId] = { ...next[message.meta.proposalId], status: message.meta.actionStatus };
        return next;
      });
    } catch (cause) {
      if (mounted.current && sequence === historySequence.current && !silent) setProblem(cause.message || 'Não foi possível carregar o histórico. Tente abrir o assistente novamente.');
    } finally {
      if (mounted.current && sequence === historySequence.current) { setHistoryLoading(false); setHistoryReady(true); }
    }
  }, []);

  useEffect(() => {
    if (!open) { stopVoice(); stopSpeech(); setHistoryReady(false); return; }
    const previousFocus = document.activeElement;
    setProblem('');
    autoScroll.current = true;
    loadHistory();
    const focusTimer = window.setTimeout(() => textareaRef.current?.focus(), 100);
    const onKey = (event) => {
      if (event.key === 'Escape') { stopVoice(); stopSpeech(); if (!embedded) { event.preventDefault(); onCloseRef.current?.(); } }
      if (!embedded && event.key === 'Tab' && panelRef.current) {
        const elements = [...panelRef.current.querySelectorAll('button:not([disabled]), textarea:not([disabled]), summary, a[href]')].filter((element) => element.getClientRects().length);
        const first = elements[0]; const last = elements.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { window.clearTimeout(focusTimer); document.removeEventListener('keydown', onKey); historySequence.current++; stopVoice(); stopSpeech(); if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus(); };
  }, [open, embedded, loadHistory, stopSpeech, stopVoice]);

  useEffect(() => {
    const area = textareaRef.current;
    if (!area) return;
    area.style.height = 'auto';
    area.style.height = `${Math.min(area.scrollHeight, 150)}px`;
  }, [draft, open]);

  useEffect(() => {
    if (open && autoScroll.current) threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight, behavior: sending ? 'auto' : 'smooth' });
  }, [messages, proposals, sending, historyLoading, open]);

  const refreshData = useCallback(async () => {
    try { await reload?.(); } catch { notify?.('A operação foi salva. Atualize o painel para consultar os dados recentes.', 'info'); }
  }, [reload, notify]);

  const sendMessage = useCallback(async (text, clearDraft = true) => {
    const content = String(text || '').trim();
    if ((!content && !attachments.length) || sendingRef.current || uploading) return;
    if (content.length > 6000) { setProblem('Use uma mensagem de até 6.000 caracteres.'); return; }
    sendingRef.current = true;
    setSending(true); setProblem(''); setVoiceHint(''); stopVoice(); stopSpeech();
    const sentAttachments = [...attachments];
    const outgoing = content || 'Identifique a peça nas imagens e me ajude a relacioná-la com o estoque. Pergunte se faltar referência ou aplicação.';
    const signature = JSON.stringify({ outgoing, ids: sentAttachments.map(row => row.id) });
    if (pendingRequest.current?.signature !== signature) pendingRequest.current = { signature, id: freshId() };
    if (clearDraft) setDraft('');
    autoScroll.current = true;
    setMessages((previous) => [...previous, { id: `local-${freshId()}`, role: 'user', content: outgoing, meta: { attachmentIds: sentAttachments.map(row => row.id) }, createdAt: new Date().toISOString() }]);
    try {
      const result = await api('/api/chat', { method: 'POST', body: { message: outgoing, requestId: pendingRequest.current.id, attachmentIds: sentAttachments.map(row => row.id) } });
      if (!mounted.current) return;
      pendingRequest.current = null; setAttachments([]);
      if (result.message) {setMessages((previous) => [...previous, result.message]);if(data.account?.preferences?.voiceReadReplies&&hasSpeech)readMessage(result.message);}
      if (result.proposal) setProposals((previous) => ({ ...previous, [result.proposal.id]: result.proposal }));
      await refreshData();
    } catch (cause) {
      if (!mounted.current) return;
      setProblem(cause.message || 'Não consegui enviar sua mensagem. Confira a conexão e tente novamente.');
      if (clearDraft) setDraft(content);
      if (cause.response?.message?.role === 'assistant') setMessages((previous) => [...previous, cause.response.message]);
      else setMessages((previous) => [...previous, { id: `error-${freshId()}`, role: 'assistant', content: cause.message || 'Não foi possível concluir o pedido. Nenhuma ação foi executada.', meta: { mode: 'error' }, createdAt: new Date().toISOString() }]);
    } finally {
      sendingRef.current = false;
      if (mounted.current) { setSending(false); textareaRef.current?.focus(); }
    }
  }, [refreshData, stopSpeech, stopVoice, attachments, uploading, data.account?.preferences?.voiceReadReplies]);

  useEffect(() => {
    if (!initialMessage) { consumedInitial.current = null; return; }
    if (!open || !historyReady || sending || consumedInitial.current === initialMessage) return;
    consumedInitial.current = initialMessage;
    sendMessage(initialMessage, false);
    onConsumed?.();
  }, [initialMessage, open, historyReady, sending, sendMessage, onConsumed]);

  const performAction = useCallback(async (proposal, action) => {
    if (activeAction) return;
    setActiveAction(`${proposal.id}:${action}`); setProblem('');
    try {
      const result = await api(`/api/actions/${encodeURIComponent(proposal.id)}/${action}`, { method: 'POST', body: {} });
      if (!mounted.current) return;
      setProposals((previous) => ({ ...previous, [proposal.id]: result.proposal || { ...proposal, status: action === 'confirm' ? 'confirmed' : 'cancelled' } }));
      notify?.(action === 'confirm' ? result.alreadyConfirmed ? 'Essa ação já foi registrada.' : 'Ação confirmada e registrada.' : 'Proposta cancelada.', 'success');
      await refreshData();
      await loadHistory({ silent: true });
    } catch (cause) {
      if (!mounted.current) return;
      setProblem(cause.message || 'Não foi possível concluir essa ação.');
      if (cause.status === 409 && /mudou|expirou/.test(cause.message)) setProposals((previous) => ({ ...previous, [proposal.id]: { ...proposal, status: 'stale' } }));
    } finally { if (mounted.current) setActiveAction(''); }
  }, [activeAction, loadHistory, notify, refreshData]);

  const toggleVoice = () => {
    if (listening || voiceStarting.current) { stopVoice(); return; }
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) { setProblem('Este navegador não oferece reconhecimento de voz. Use Chrome ou Edge com acesso ao microfone, ou digite o comando abaixo.'); return; }
    setProblem(''); stopSpeech(); setVoiceHint(voiceAutoSend ? 'Fale seu pedido. Ele será enviado quando a fala terminar.' : 'O áudio será transcrito aqui. Revise o texto antes de enviar.');
    const recognition = new Recognition();
    let heardSpeech = false;
    let latestTranscript = '';
    let voiceFailed = false;
    const autoSendThisTurn = voiceAutoSend;
    recognitionRef.current = recognition;
    voiceDraft.current = draft.trim();
    voiceStarting.current = true;
    recognition.lang = 'pt-BR'; recognition.interimResults = true; recognition.continuous = false; recognition.maxAlternatives = 1;
    recognition.onstart = () => { voiceStarting.current = false; if (mounted.current) setListening(true); };
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results).map((result) => result[0]?.transcript || '').join(' ');
      if (transcript.trim()) heardSpeech = true;
      latestTranscript = [voiceDraft.current, transcript].filter(Boolean).join(' ').slice(0, 6000);
      if (mounted.current) setDraft(latestTranscript);
    };
    recognition.onerror = (event) => {
      voiceFailed = true;
      voiceStarting.current = false;
      if (!mounted.current) return;
      setListening(false);
      if (event.error === 'aborted') return;
      const errors = { 'not-allowed': 'O acesso ao microfone foi negado. Libere o microfone nas permissões do navegador e tente novamente.', 'service-not-allowed': 'O reconhecimento de voz está bloqueado neste navegador. Você pode continuar digitando.', 'audio-capture': 'Não encontrei um microfone disponível. Confira se ele está conectado e liberado.', 'no-speech': 'Não consegui ouvir a fala. Clique no microfone e tente novamente.', network: 'O serviço de reconhecimento de voz não respondeu. Confira a conexão ou digite o comando.' };
      setProblem(errors[event.error] || 'Não foi possível reconhecer a voz. Tente novamente ou digite sua mensagem.');
    };
    recognition.onend = () => { voiceStarting.current = false; if (recognitionRef.current === recognition) recognitionRef.current = null; if (mounted.current) { setListening(false); if (heardSpeech && autoSendThisTurn && !voiceFailed) { setVoiceHint('Pedido de voz enviado.'); sendMessage(latestTranscript); } else setVoiceHint(heardSpeech ? 'Revise a transcrição e clique em enviar quando estiver pronta.' : ''); } };
    try { recognition.start(); } catch { voiceStarting.current = false; setListening(false); setProblem('Não foi possível iniciar o microfone. Confira as permissões e tente novamente.'); }
  };

  const uploadImages = async (event) => {
    const files = [...(event.target.files || [])]; event.target.value = '';
    if (!files.length) return;
    if (attachments.length + files.length > 3) { setProblem('Anexe até três imagens por mensagem.'); return; }
    setUploading(true); setProblem('');
    try { for (const file of files) { if (file.size > 3 * 1024 * 1024) throw new Error('Cada imagem deve ter até 3 MB.'); const body = new FormData(); body.append('file', file); const attachment = await api('/api/attachments', { method: 'POST', body }); setAttachments(previous => previous.some(row => row.id === attachment.id) ? previous : [...previous, attachment]); } }
    catch (cause) { setProblem(cause.message); }
    finally { setUploading(false); }
  };

  const readMessage = (message) => {
    if (!hasSpeech) return;
    if (speakingId === message.id) { stopSpeech(); return; }
    stopVoice(); stopSpeech();
    const utterance = new SpeechSynthesisUtterance(String(message.content).replace(/[*#`]/g, '').slice(0, 9000));
    utterance.lang = 'pt-BR'; utterance.rate = 1;
    utterance.onend = () => { speechOwned.current = false; if (mounted.current) setSpeakingId(''); };
    utterance.onerror = () => { speechOwned.current = false; if (mounted.current) { setSpeakingId(''); setProblem('Não foi possível reproduzir a leitura em voz alta.'); } };
    speechOwned.current = true; setSpeakingId(message.id); window.speechSynthesis.speak(utterance);
  };

  const navigate = (message) => {
    const view = message.meta?.navigation;
    if (!VIEW_LABELS[view]) return;
    onNavigate?.(view);
    setNavigated((previous) => new Set([...previous, message.id]));
  };

  if (!open) return null;
  return <div className={`wa-shell ${embedded ? 'wa-embedded' : ''}`}>
    {!embedded && <div className="wa-backdrop" onClick={onClose} aria-hidden="true" />}
    <aside className="wa-panel" ref={panelRef} role={embedded ? 'region' : 'dialog'} aria-modal={embedded ? undefined : 'true'} aria-labelledby="wa-title">
      <header className="wa-header">
        <div className="wa-brand-icon" aria-hidden="true"><Wrench size={25} strokeWidth={1.7}/></div>
        <div className="wa-header-text"><h2 id="wa-title">{embedded ? 'Converse com a Oficina' : 'Assistente da oficina'}</h2><span className={`wa-provider ${!localMode && ai.status === 'connected' ? 'is-connected' : ''}`}><Circle size={6} fill="currentColor" />{PROVIDER_LABELS[ai.provider] || 'Assistente'}{!localMode && ai.status !== 'connected' ? ai.status === 'configured' ? ' · configurado' : ' · não conectado' : ''}</span></div>
        {embedded ? <button type="button" className="wa-icon-button" onClick={() => onNavigate?.('integrations')} aria-label="Configurar inteligência artificial"><Settings2 size={18}/></button> : <button type="button" className="wa-icon-button wa-close" onClick={onClose} aria-label="Fechar assistente" title="Fechar (Esc)"><X size={19} /></button>}
      </header>

      <div className="wa-thread" ref={threadRef} onScroll={(event) => { const element = event.currentTarget; const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 100; autoScroll.current = atBottom; setShowScrollButton(!atBottom); }} role="log" aria-live="polite" aria-relevant="additions text">
        {historyLoading && <div className="wa-history-loading"><LoaderCircle size={17} className="wa-spin" />Carregando conversa…</div>}
        {!historyLoading && messages.length === 0 && <div className="wa-welcome">
          <div className="wa-welcome-symbol"><Sparkles size={29} strokeWidth={1.4} /></div>
          <span className="wa-eyebrow">SUA OPERAÇÃO, MAIS SIMPLES</span>
          <h3>O que vamos fazer<br/>na oficina hoje?</h3>
          <p>Conte o atendimento, as peças e quem vai fazer o serviço.<br/>Eu organizo a OS, o estoque e os comissionamentos.</p>
          {embedded && <button type="button" className={`welcome-voice-button ${listening ? 'is-recording' : ''}`} onClick={toggleVoice}>{listening ? <MicOff size={20}/> : <Mic size={20}/>} {listening ? 'Ouvindo seu pedido…' : 'Falar com a Oficina'}</button>}
          {embedded && <button type="button" className="chat-intake-example" onClick={() => { setDraft('Criar OS para cliente [nome]; placa [placa]; veículo [modelo]; mecânico [nome]; serviço [descrição] 1 x [valor]; peça [SKU] 1 x [valor]; 1 hora'); textareaRef.current?.focus(); }}><Wrench size={16}/><span>Registrar um novo atendimento<small>Cliente, veículo, mecânico, serviços e peças em uma mensagem</small></span><ArrowRight size={16}/></button>}
          <div className="wa-suggestions">{SUGGESTIONS.map((item) => <button type="button" key={item.prompt} onClick={() => sendMessage(item.prompt)} disabled={sending}><span><strong>{item.label}</strong><small>{item.detail}</small></span><ArrowRight size={17} /></button>)}</div>
          {localMode && <div className="wa-local-info"><span>Comandos internos disponíveis.</span><button type="button" onClick={() => onNavigate?.('integrations')}>Conectar um modelo de IA <ArrowRight size={12} /></button></div>}
        </div>}

        {messages.map((message) => {
          const isUser = message.role === 'user';
          if (!isUser && message.role !== 'assistant') return null;
          const proposalId = message.meta?.proposalId;
          const proposal = firstProposalMessages.get(proposalId) === message.id ? proposals[proposalId] : undefined;
          const navigation = VIEW_LABELS[message.meta?.navigation];
          return <article className={`wa-message ${isUser ? 'is-user' : 'is-assistant'} ${message.meta?.mode === 'error' ? 'is-error' : ''}`} key={message.id}>
            {!isUser && <div className="wa-message-author"><span className="wa-small-avatar"><Sparkles size={13} /></span><strong>Assistente</strong>{message.meta?.mode === 'commands' && <span className="wa-message-mode">Comando local</span>}{message.meta?.mode === 'ai' && <span className="wa-message-mode">{PROVIDER_LABELS[message.meta.provider] || 'IA'}</span>}</div>}
            <div className="wa-bubble"><MessageText content={message.content} /></div>
            {message.meta?.attachmentIds?.length > 0 && <div className="chat-message-images">{message.meta.attachmentIds.map(id => <a key={id} href={`/api/attachments/${encodeURIComponent(id)}/content`} target="_blank" rel="noreferrer"><img src={`/api/attachments/${encodeURIComponent(id)}/content`} alt="Imagem anexada ao atendimento"/></a>)}</div>}
            {message.meta?.operationResult && <ConversationResult result={message.meta.operationResult} onNavigate={onNavigate} onAsk={sendMessage}/>}
            {message.meta?.supplierOptions && <SupplierOptions options={message.meta.supplierOptions} productName={message.meta.supplierOptions.query?.productName} onAsk={sendMessage}/>}
            {message.meta?.supplierRequest && <SupplierRequest request={message.meta.supplierRequest}/>}
            {!message.meta?.operationResult?.supplierResearch && <SupplierResearch research={message.meta?.supplierResearch}/>}
            {proposal && <ProposalCard proposal={proposal} data={data} busy={activeAction} onAction={performAction} />}
            {navigation && <button type="button" className="wa-navigation" onClick={() => navigate(message)} disabled={navigated.has(message.id)}>{navigated.has(message.id) ? <Check size={14} /> : <ArrowRight size={14} />}{navigated.has(message.id) ? `${navigation} aberto` : `Abrir ${navigation.toLowerCase()}`}</button>}
            <div className="wa-message-meta">{timestamp(message.createdAt)}{!isUser && hasSpeech && <button type="button" className="wa-read-button" onClick={() => readMessage(message)} aria-label={speakingId === message.id ? 'Parar leitura' : 'Ouvir resposta'} title={speakingId === message.id ? 'Parar leitura' : 'Ouvir resposta'}>{speakingId === message.id ? <Square size={12} /> : <Volume2 size={13} />}</button>}</div>
          </article>;
        })}

        {orphanProposals.map((proposal) => <ProposalCard key={proposal.id} proposal={proposal} data={data} busy={activeAction} onAction={performAction} />)}
        {sending && <div className="wa-thinking" role="status"><span className="wa-small-avatar"><Sparkles size={13} /></span><span className="wa-thinking-dots"><i /><i /><i /></span><span>{localMode ? 'Consultando seus registros' : 'Preparando a resposta'}</span></div>}
      </div>

      {showScrollButton && <button type="button" className="wa-scroll-down" onClick={() => { autoScroll.current = true; threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight, behavior: 'smooth' }); }} aria-label="Ir para as mensagens mais recentes"><ArrowDown size={16} /></button>}
      <footer className="wa-composer-area">
        {problem && <div className="wa-error-box" role="alert"><CircleAlert size={15} /><span>{problem}</span><button type="button" onClick={() => setProblem('')} aria-label="Fechar aviso"><X size={14} /></button></div>}
        {listening && <div className="wa-listening" role="status"><span className="wa-recording-dot" />Ouvindo… fale seu comando<button type="button" onClick={stopVoice}>Parar</button></div>}
        {!listening && voiceHint && <div className="wa-voice-hint" role="status">{voiceHint}</div>}
        <div className="voice-options"><label><input type="checkbox" checked={voiceAutoSend} onChange={event => { setVoiceAutoSend(event.target.checked); localStorage.setItem('oficina-voice-send', String(event.target.checked));api('/api/account',{method:'PATCH',body:{preferences:{voiceAutoSend:event.target.checked}}}).then(()=>refreshData()).catch(()=>{}); }}/><span>Enviar ao terminar de falar</span></label><span>{data.operationsSettings?.executionMode === 'confirm' ? 'Revisão antes de criar a OS' : 'Atendimento automático'}</span></div>
        {attachments.length > 0 && <div className="chat-attachments">{attachments.map(attachment => <div key={attachment.id}><img src={attachment.url || `/api/attachments/${attachment.id}/content`} alt={attachment.name || 'Imagem anexada'}/><button type="button" aria-label={`Remover ${attachment.name || 'imagem'}`} onClick={() => setAttachments(previous => previous.filter(row => row.id !== attachment.id))}><X size={12}/></button></div>)}</div>}
        <input type="file" hidden ref={uploadRef} multiple accept="image/png,image/jpeg,image/webp" onChange={uploadImages}/>
        <form className={`wa-composer ${listening ? 'is-listening' : ''}`} onSubmit={(event) => { event.preventDefault(); sendMessage(draft); }}>
          <label className="wa-sr-only" htmlFor="wa-message-input">Mensagem para o assistente</label>
          <textarea id="wa-message-input" ref={textareaRef} value={draft} maxLength={6000} rows={2} placeholder="Descreva o serviço, o cliente, as peças e o mecânico…" onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); sendMessage(draft); } }} disabled={sending} />
          <div className="wa-composer-bottom"><div className="wa-input-help"><button type="button" className="wa-mic-button" disabled={sending || uploading} onClick={() => uploadRef.current?.click()} aria-label="Anexar foto da peça" title="Anexar foto da peça">{uploading ? <LoaderCircle size={18} className="wa-spin"/> : <ImagePlus size={18}/>}</button><button type="button" className={`wa-mic-button ${listening ? 'is-recording' : ''}`} onClick={toggleVoice} disabled={sending} aria-label={listening ? 'Parar gravação de voz' : 'Usar comando de voz'} title={listening ? 'Parar gravação' : 'Ditar uma mensagem'}>{listening ? <MicOff size={18} /> : <Mic size={18} />}</button><span>{draft.length > 5500 ? `${draft.length}/6.000` : 'Shift + Enter para nova linha'}</span></div><button type="submit" className="wa-send-button" disabled={sending || uploading || (!draft.trim() && !attachments.length)} aria-label="Enviar mensagem" title="Enviar mensagem">{sending ? <LoaderCircle size={17} className="wa-spin" /> : <ArrowUp size={18} />}</button></div>
        </form>
        <p className="wa-composer-note">{localMode ? 'Comandos locais · sem modelo de IA conectado' : data.operationsSettings?.executionMode === 'confirm' ? 'Confira os dados antes de confirmar a criação da OS.' : 'Pedidos completos criam a OS. Dados incompletos geram uma pergunta.'}</p>
      </footer>
    </aside>
  </div>;
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowDownToLine, ArrowRight, Check, CheckCircle2, ChevronLeft, ChevronRight, Columns3, FileInput, FileSpreadsheet, FolderOpen, Loader2, PencilLine, Search, Table2, UploadCloud, X } from 'lucide-react';
import { api, money, formatDate } from './api';
import './workbook.css';

const PAGE_SIZE = 200;
const TARGETS = {
  inventory: { title: 'Estoque de peças', description: 'Cadastre peças e atualize os saldos por código.', fields: { sku: 'Código / SKU', name: 'Descrição da peça', quantity: 'Quantidade', minQuantity: 'Estoque mínimo', unit: 'Unidade', cost: 'Custo', salePrice: 'Preço de venda', category: 'Categoria', location: 'Localização', supplier: 'Fornecedor' }, required: ['sku', 'name', 'quantity'] },
  customers: { title: 'Clientes', description: 'Organize seus clientes; documentos existentes serão atualizados.', fields: { name: 'Nome / razão social', document: 'CPF / CNPJ', phone: 'Telefone', email: 'E-mail' }, required: ['name'] },
  records: { title: 'Registros financeiros', description: 'Traga receitas, despesas e registros de caixa.', fields: { date: 'Data', description: 'Descrição', amount: 'Valor', type: 'Entrada / saída', category: 'Categoria' }, required: ['date', 'description', 'amount'] }
};
const number = (value) => new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 8 }).format(value || 0);
const fileSize = (bytes) => bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1).replace('.', ',')} MB`;
const showValue = (value) => value === null || value === undefined ? '' : typeof value === 'boolean' ? value ? 'Sim' : 'Não' : typeof value === 'number' ? number(value) : String(value);
const columnLetter = (index) => { let result = ''; for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + ((value - 1) % 26)) + result; return result; };

function Modal({ title, subtitle, onClose, busy, children, wide = false }) {
  const box = useRef(null);
  const closeRef = useRef(onClose), busyRef = useRef(busy);
  closeRef.current = onClose; busyRef.current = busy;
  useEffect(() => {
    const previous = document.activeElement;
    (box.current?.querySelector('input, select, textarea') || box.current?.querySelector('button'))?.focus();
    const handler = (event) => {
      if (event.key === 'Escape' && !busyRef.current) closeRef.current();
      if (event.key === 'Tab') {
        const focusable = Array.from(box.current?.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href],textarea:not([disabled])') || []);
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', handler);
    return () => { document.removeEventListener('keydown', handler); previous?.focus?.(); };
  }, []);
  return <div className="wb-modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
    <section className={`wb-modal ${wide ? 'wb-modal-wide' : ''}`} ref={box} role="dialog" aria-modal="true" aria-label={title}>
      <header className="wb-modal-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="wb-icon-button" aria-label="Fechar janela" disabled={busy} onClick={onClose}><X size={20} /></button></header>
      {children}
    </section>
  </div>;
}

function CellEditor({ cell, workbookId, sheet, onClose, onSaved, notify }) {
  const [type, setType] = useState(cell.value === null ? 'empty' : typeof cell.value === 'number' ? 'number' : typeof cell.value === 'boolean' ? 'boolean' : 'text');
  const [value, setValue] = useState(cell.value === null ? '' : String(cell.value));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const coordinate = `${columnLetter(cell.column)}${sheet.headerRow + cell.row + 2}`;
  async function save(event) {
    event.preventDefault(); setError('');
    let next = value;
    if (type === 'empty') next = null;
    if (type === 'boolean') next = value === 'true';
    if (type === 'number') {
      const trimmed = value.trim();
      if (!trimmed) return setError('Informe um número ou selecione Célula vazia.');
      next = Number(trimmed.includes(',') ? trimmed.replace(/\./g, '').replace(',', '.') : trimmed);
      if (!Number.isFinite(next)) return setError('Informe um número válido. Exemplo: 12,50.');
    }
    setBusy(true);
    try {
      await api(`/api/workbooks/${workbookId}/cell`, { method: 'PATCH', body: JSON.stringify({ sheet: sheet.name, headerRow: sheet.headerRow, row: cell.row, column: cell.column, value: next }) });
      await onSaved(); notify(`Célula ${coordinate} atualizada. O arquivo original foi preservado.`); onClose();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  return <Modal title={`Editar célula ${coordinate}`} subtitle={`${sheet.name} · ${sheet.headers[cell.column]}`} onClose={onClose} busy={busy}>
    <form onSubmit={save}>
      <div className="wb-modal-body wb-cell-form">
        <label>Tipo de valor<select value={type} onChange={(event) => { setType(event.target.value); if (event.target.value === 'boolean') setValue('true'); }}><option value="text">Texto</option><option value="number">Número</option><option value="boolean">Sim / não</option><option value="empty">Célula vazia</option></select></label>
        {type === 'boolean' ? <label>Valor<select value={value} onChange={(event) => setValue(event.target.value)}><option value="true">Sim</option><option value="false">Não</option></select></label> : type !== 'empty' && <label>Valor<input autoFocus value={value} onChange={(event) => setValue(event.target.value)} inputMode={type === 'number' ? 'decimal' : undefined} maxLength={32767} /></label>}
        <p className="wb-helper">A alteração fica salva na cópia do aplicativo. Para atualizar a operação, revise e importe a planilha novamente.</p>
        {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} />{error}</div>}
      </div>
      <footer className="wb-modal-footer"><button type="button" className="wb-button" disabled={busy} onClick={onClose}>Cancelar</button><button className="wb-button wb-button-primary" disabled={busy}>{busy ? <Loader2 size={16} className="wb-spin" /> : <Check size={16} />}Salvar alteração</button></footer>
    </form>
  </Modal>;
}

function ImportDialog({ workbook, sheet, onClose, onImported, notify }) {
  const [target, setTarget] = useState('inventory');
  const [mapping, setMapping] = useState(sheet.suggestedMapping?.inventory || {});
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const definition = TARGETS[target];
  const ready = definition.required.every((field) => mapping[field] !== undefined && mapping[field] !== '' && mapping[field] !== -1);
  const updatesStock = target === 'inventory' && (preview?.warnings || []).some((warning) => warning.includes('substituirá'));
  function changeTarget(value) { setTarget(value); setMapping(sheet.suggestedMapping?.[value] || {}); setPreview(null); setError(''); setOverwrite(false); }
  function changeMapping(field, value) { setMapping((previous) => ({ ...previous, [field]: value === '' ? -1 : Number(value) })); setPreview(null); setOverwrite(false); }
  const payload = () => ({ sheet: sheet.name, headerRow: sheet.headerRow, target, mapping });
  async function validate() {
    setBusy(true); setError(''); setPreview(null); setOverwrite(false);
    try { setPreview(await api(`/api/workbooks/${workbook.id}/preview`, { method: 'POST', body: JSON.stringify(payload()) })); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  async function commit() {
    setBusy(true); setError('');
    try {
      const result = await api(`/api/workbooks/${workbook.id}/import`, { method: 'POST', body: JSON.stringify(payload()) });
      await onImported();
      notify(result.alreadyImported ? 'Este conteúdo já havia sido importado. Os registros foram preservados.' : `Importação concluída: ${number(result.imported)} criado(s), ${number(result.updated)} atualizado(s).`);
      onClose();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  const previewFields = Object.keys(definition.fields).filter((key) => preview?.rows.some((row) => row[key] !== undefined));
  return <Modal wide title="Importar para a operação" subtitle={`${workbook.name} · ${sheet.name}`} onClose={onClose} busy={busy}>
    <div className="wb-modal-body wb-import-body">
      <div className="wb-import-top"><div className="wb-step-label"><span>1</span><div><h3>Escolha o destino</h3><p>{definition.description}</p></div></div><select aria-label="Destino dos dados" value={target} disabled={busy} onChange={(event) => changeTarget(event.target.value)}>{Object.entries(TARGETS).map(([key, value]) => <option key={key} value={key}>{value.title}</option>)}</select></div>
      <div className="wb-mapping-title"><h4>Associe as colunas</h4><button className="wb-text-button" disabled={busy} onClick={() => { setMapping(sheet.suggestedMapping?.[target] || {}); setPreview(null); setOverwrite(false); }}>Usar sugestão automática</button></div>
      <div className="wb-mapping-grid">
        {Object.entries(definition.fields).map(([field, title]) => <label key={field}><span>{title}{definition.required.includes(field) && <b aria-label="obrigatório"> *</b>}</span><select disabled={busy} value={mapping[field] === undefined || mapping[field] === -1 ? '' : mapping[field]} onChange={(event) => changeMapping(field, event.target.value)}><option value="">{definition.required.includes(field) ? 'Selecionar coluna' : 'Não importar este campo'}</option>{sheet.headers.map((header, index) => <option value={index} key={index}>{columnLetter(index)} · {header}</option>)}</select></label>)}
      </div>
      <p className="wb-helper">* Campos obrigatórios. Serão consideradas todas as linhas da aba, a partir da linha {sheet.headerRow + 2}.</p>
      {preview && <section className="wb-preview-section">
        <div className="wb-step-label"><span>2</span><div><h3>Revise os registros</h3><p>Nenhuma alteração é feita até a confirmação da importação.</p></div></div>
        <div className="wb-preview-counts"><span className="wb-count-valid"><CheckCircle2 size={16} />{number(preview.validCount)} válidos</span><span className={preview.invalidCount ? 'wb-count-invalid' : ''}><AlertCircle size={16} />{number(preview.invalidCount)} com erro</span>{preview.emptyRows > 0 && <span>{number(preview.emptyRows)} linhas vazias ignoradas</span>}</div>
        {preview.warnings.map((warning, index) => <div className="wb-alert wb-alert-warning" key={index}><AlertCircle size={16} /><span>{warning}</span></div>)}
        {preview.errors.length > 0 && <div className="wb-validation-errors" role="alert"><strong>Corrija as linhas indicadas antes de importar.</strong>{preview.errors.slice(0, 12).map((entry, index) => <p key={index}><span>Linha {entry.row}</span>{entry.message}</p>)}{preview.errors.length > 12 && <small>Mais {number(preview.errors.length - 12)} erro(s) identificado(s).</small>}</div>}
        {preview.rows.length > 0 && <><div className="wb-preview-table-wrap"><table className="wb-preview-table"><thead><tr><th>Linha</th><th>Ação</th>{previewFields.map((field) => <th key={field}>{definition.fields[field]}</th>)}</tr></thead><tbody>{preview.rows.slice(0, 20).map((row) => <tr key={row._row}><td>{row._row}</td><td><span className={`wb-action-pill wb-action-${row._action}`}>{row._action === 'update' ? 'Atualizar' : row._action === 'skip' ? 'Já importado' : 'Criar'}</span></td>{previewFields.map((field) => <td key={field}>{['cost', 'salePrice', 'amount'].includes(field) && typeof row[field] === 'number' ? money(row[field]) : showValue(row[field])}</td>)}</tr>)}</tbody></table></div><p className="wb-helper">Prévia de {Math.min(20, preview.rows.length)} de {number(preview.validCount)} registros válidos. A importação considera todos os registros.</p></>}
        {updatesStock && !preview.alreadyImported && <label className="wb-overwrite-check"><input type="checkbox" checked={overwrite} disabled={busy} onChange={(event) => setOverwrite(event.target.checked)} /><span>Confirmo substituir o saldo atual dos códigos existentes pelas quantidades desta planilha.</span></label>}
      </section>}
      {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} />{error}</div>}
    </div>
    <footer className="wb-modal-footer wb-import-footer"><span>{preview?.alreadyImported ? 'Este conteúdo já está na operação.' : preview ? 'Importação validada no servidor' : 'Faça a validação antes de confirmar.'}</span><div><button className="wb-button" onClick={onClose} disabled={busy}>Cancelar</button>{!preview ? <button className="wb-button wb-button-primary" disabled={!ready || busy} onClick={validate}>{busy ? <Loader2 size={16} className="wb-spin" /> : <CheckCircle2 size={16} />}Validar importação</button> : <><button className="wb-button" disabled={busy} onClick={validate}>Revalidar</button><button className="wb-button wb-button-primary" disabled={busy || preview.invalidCount > 0 || !preview.validCount || preview.alreadyImported || (updatesStock && !overwrite)} onClick={commit}>{busy ? <Loader2 size={16} className="wb-spin" /> : <ArrowRight size={16} />}Importar {number(preview.validCount)} registros</button></>}</div></footer>
  </Modal>;
}

export default function WorkbookView({ workbooks = [], reload, notify, initialWorkbookId = '', onConsumed, uploadLimitMb = 20 }) {
  const [selectedId, setSelectedId] = useState('');
  const [sheetName, setSheetName] = useState('');
  const [headerRow, setHeaderRow] = useState(null);
  const [headerInput, setHeaderInput] = useState('1');
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(null);
  const [importing, setImporting] = useState(false);
  const inputRef = useRef(null);
  const dragDepth = useRef(0);
  const consumedWorkbook = useRef('');
  const selectedWorkbook = workbooks.find((workbook) => workbook.id === selectedId);
  useEffect(() => { if (!selectedId && !initialWorkbookId && workbooks.length) setSelectedId(workbooks[0].id); }, [workbooks, selectedId, initialWorkbookId]);
  useEffect(() => {
    if (!initialWorkbookId) { consumedWorkbook.current = ''; return; }
    if (consumedWorkbook.current === initialWorkbookId) return;
    consumedWorkbook.current = initialWorkbookId;
    chooseWorkbook(initialWorkbookId);
    onConsumed?.();
  }, [initialWorkbookId, onConsumed]);
  useEffect(() => {
    if (!selectedId) { setView(null); return; }
    let active = true;
    setLoading(true); setError('');
    const query = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    if (sheetName) query.set('sheet', sheetName);
    if (headerRow !== null) query.set('headerRow', String(headerRow));
    api(`/api/workbooks/${selectedId}?${query}`).then((result) => { if (active) { setView(result); setHeaderInput(String(result.sheet.headerRow + 1)); } }).catch((failure) => { if (active) setError(failure.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [selectedId, sheetName, headerRow, offset, refresh, selectedWorkbook?.version]);
  const totals = useMemo(() => workbooks.reduce((sum, workbook) => ({ sheets: sum.sheets + workbook.sheets.length, rows: sum.rows + workbook.sheets.reduce((total, sheet) => total + sheet.rowCount, 0) }), { sheets: 0, rows: 0 }), [workbooks]);
  const filteredRows = useMemo(() => (view?.sheet.rows || []).map((row, index) => ({ row, index })).filter(({ row }) => !search || row.some((value) => showValue(value).toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR')))), [view, search]);
  const formulas = useMemo(() => new Set((view?.sheet.formulaCells || []).map((cell) => `${cell.row}:${cell.column}`)), [view]);
  function chooseWorkbook(id) { setSelectedId(id); setView(null); setSheetName(''); setHeaderRow(null); setOffset(0); setSearch(''); }
  function chooseSheet(name) { setSheetName(name); setHeaderRow(null); setOffset(0); setSearch(''); }
  async function updated() { await reload(); setRefresh((value) => value + 1); }
  async function upload(files) {
    if (uploading || !files?.length) return;
    setUploading(true); setError('');
    let first = null, completed = 0;
    const failures = [];
    for (const file of Array.from(files)) {
      if (!/\.(xlsx|csv)$/i.test(file.name)) { failures.push(`${file.name}: use XLSX ou CSV.`); continue; }
      if (file.size > uploadLimitMb * 1024 * 1024) { failures.push(`${file.name}: excede o limite de ${uploadLimitMb} MB.`); continue; }
      try { const body = new FormData(); body.append('file', file); const result = await api('/api/workbooks', { method: 'POST', body }); first ||= result.workbook.id; completed++; }
      catch (failure) { failures.push(`${file.name}: ${failure.message}`); }
    }
    try { if (completed) { await reload(); chooseWorkbook(first); setRefresh((value) => value + 1); notify(`${completed === 1 ? 'Planilha recebida' : `${completed} planilhas recebidas`}. Confira as abas e escolha os dados para importar.`); } }
    catch (failure) { failures.push(failure.message); }
    finally { setUploading(false); if (inputRef.current) inputRef.current.value = ''; }
    if (failures.length) { setError(failures.join(' ')); notify(failures[0], 'error'); }
  }
  function editCell(row, column, value) { if (formulas.has(`${row}:${column}`)) return notify('Células com fórmula são somente leitura. Edite e recalcule no Excel.', 'info'); setEditing({ row, column, value }); }
  function applyHeader(event) { event.preventDefault(); const value = Number(headerInput); if (!Number.isInteger(value) || value < 1) return notify('Informe o número da linha do cabeçalho.', 'error'); setHeaderRow(value - 1); setOffset(0); }
  const empty = !workbooks.length && !selectedId;
  return <div className={`wb-page ${dragging ? 'wb-is-dragging' : ''}`} onDragEnter={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth.current++; setDragging(true); } }} onDragLeave={(event) => { if (event.dataTransfer.types.includes('Files')) { dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); } }} onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={(event) => { event.preventDefault(); dragDepth.current = 0; setDragging(false); upload(event.dataTransfer.files); }}>
    <input className="wb-sr-only" ref={inputRef} type="file" accept=".xlsx,.csv" multiple onChange={(event) => upload(event.target.files)} aria-label="Selecionar planilhas" />
    <div className="wb-section-heading"><div><span className="wb-eyebrow">DADOS DA OFICINA</span><h2>Planilhas, sem sair da operação.</h2><p>Receba seus arquivos, confira os dados e transforme linhas em registros.</p></div><div className="wb-heading-actions"><a className="wb-button" href="/api/workbooks/templates/inventory"><ArrowDownToLine size={16} />Modelo de estoque</a><button className="wb-button wb-button-primary" disabled={uploading} onClick={() => inputRef.current?.click()}>{uploading ? <Loader2 size={17} className="wb-spin" /> : <UploadCloud size={17} />}{uploading ? 'Recebendo arquivos…' : 'Importar planilha'}</button></div></div>
    {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} /><span>{error}</span><button className="wb-icon-button" aria-label="Fechar mensagem de erro" onClick={() => setError('')}><X size={16} /></button></div>}
    {empty ? <section className="wb-empty"><div className="wb-empty-visual"><div className="wb-empty-mini-card"><span /><span /><span /><span /></div><div className="wb-empty-file"><FileSpreadsheet size={43} strokeWidth={1.35} /></div><div className="wb-empty-spark"><Check size={16} /></div></div><span className="wb-eyebrow">SEU PONTO DE PARTIDA</span><h3>As planilhas que você já usa.<br />Agora, conectadas ao seu dia.</h3><p>Arraste seu Excel de estoque, clientes ou registros para cá. Você pode visualizar, editar e revisar tudo antes de importar.</p><button className="wb-button wb-button-primary" disabled={uploading} onClick={() => inputRef.current?.click()}>{uploading ? <Loader2 size={18} className="wb-spin" /> : <UploadCloud size={18} />}Escolher meu primeiro arquivo</button><span className="wb-file-hint">XLSX ou CSV · até {uploadLimitMb} MB por arquivo</span><div className="wb-empty-benefits"><span><CheckCircle2 size={16} />Original preservado</span><span><Columns3 size={16} />Colunas mapeadas</span><span><FileInput size={16} />Prévia antes de importar</span></div></section> : <>
      <div className="wb-summary-strip"><div><span className="wb-summary-icon"><FolderOpen size={19} /></span><p><strong>{number(workbooks.length)}</strong><span>arquivos recebidos</span></p></div><div><span className="wb-summary-icon"><Table2 size={19} /></span><p><strong>{number(totals.sheets)}</strong><span>abas disponíveis</span></p></div><div><span className="wb-summary-icon"><Columns3 size={19} /></span><p><strong>{number(totals.rows)}</strong><span>linhas nos arquivos</span></p></div><span className="wb-local-note"><span />Arquivos salvos neste computador</span></div>
      <div className="wb-workspace"><aside className="wb-file-sidebar"><div className="wb-file-sidebar-title"><h3>Meus arquivos</h3><span>{workbooks.length}</span></div><div className="wb-file-list">{workbooks.map((workbook) => <button key={workbook.id} className={`wb-file-item ${workbook.id === selectedId ? 'is-active' : ''}`} onClick={() => chooseWorkbook(workbook.id)}><span className="wb-file-symbol"><FileSpreadsheet size={21} /></span><span className="wb-file-copy"><strong title={workbook.name}>{workbook.name}</strong><span>{workbook.sheets.length} {workbook.sheets.length === 1 ? 'aba' : 'abas'} · {fileSize(workbook.size)}</span><small>{formatDate(workbook.createdAt)}</small></span>{workbook.version > 1 && <i title="Cópia editada"><PencilLine size={12} /></i>}</button>)}</div><button className="wb-add-file" disabled={uploading} onClick={() => inputRef.current?.click()}><UploadCloud size={20} /><span>Arraste um arquivo<br /><strong>ou clique para selecionar</strong></span></button></aside>
        <section className="wb-viewer" aria-label="Visualizador da planilha">
          {loading && !view ? <div className="wb-viewer-loading"><Loader2 className="wb-spin" size={26} /><p>Abrindo sua planilha…</p></div> : view ? <>
            <div className="wb-viewer-head"><div><span className="wb-file-type">{view.workbook.name.toLowerCase().endsWith('.csv') ? 'CSV' : 'EXCEL'}</span><h3 title={view.workbook.name}>{view.workbook.name}</h3><p>{number(view.sheet.rowCount)} linhas · {view.sheet.columnCount} colunas{view.workbook.version > 1 ? ` · versão ${view.workbook.version}` : ''}</p></div><div className="wb-viewer-actions"><a className="wb-icon-button" title="Baixar original" aria-label="Baixar arquivo original" href={`/api/workbooks/${selectedId}/download`}><ArrowDownToLine size={18} /></a>{view.workbook.version > 1 && <a className="wb-button wb-button-small" href={`/api/workbooks/${selectedId}/download?version=current`}><PencilLine size={14} />Cópia editada</a>}<button className="wb-button wb-button-primary wb-button-small" disabled={loading || !view.sheet.rowCount} onClick={() => setImporting(true)}>Usar na operação<ArrowRight size={15} /></button></div></div>
            <div className="wb-sheet-tabs" role="tablist" aria-label="Abas da planilha">{view.workbook.sheets.map((sheet) => <button key={sheet.name} role="tab" aria-selected={sheet.name === view.sheet.name} className={sheet.name === view.sheet.name ? 'is-active' : ''} disabled={loading} onClick={() => chooseSheet(sheet.name)}><Table2 size={14} />{sheet.name}<span>{number(sheet.rowCount)}</span></button>)}</div>
            {view.workbook.warning && <div className="wb-formula-warning"><AlertCircle size={15} /><span>{view.workbook.warning}</span></div>}
            <div className="wb-grid-toolbar"><label className="wb-search"><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar nesta página" aria-label="Buscar nesta página" /></label><form className="wb-header-control" onSubmit={applyHeader}><label htmlFor="wb-header-row">Cabeçalho na linha</label><input id="wb-header-row" type="number" min="1" value={headerInput} onChange={(event) => setHeaderInput(event.target.value)} /><button type="submit" disabled={loading} title="Aplicar linha de cabeçalho">Aplicar</button></form></div>
            <div className={`wb-grid-scroll ${loading ? 'wb-grid-loading' : ''}`} aria-busy={loading}><table className="wb-grid" style={{ minWidth: Math.max(650, view.sheet.columnCount * 145 + 44) }}><thead><tr className="wb-column-letters"><th aria-label="Linhas" /><>{view.sheet.headers.map((_, index) => <th key={index}>{columnLetter(index)}</th>)}</></tr><tr className="wb-data-headers"><th>{view.sheet.headerRow + 1}</th>{view.sheet.headers.map((header, index) => <th key={index} title={header}>{header}</th>)}</tr></thead><tbody>{filteredRows.map(({ row, index }) => <tr key={`${offset}-${index}`}><th scope="row">{view.sheet.headerRow + offset + index + 2}</th>{row.map((value, column) => { const formula = formulas.has(`${offset + index}:${column}`); return <td key={column} className={`${typeof value === 'number' ? 'wb-number-cell' : ''} ${formula ? 'wb-formula-cell' : ''}`} title={formula ? 'Fórmula: último resultado salvo. Somente leitura.' : `${showValue(value)}${value === null ? '' : '\n'}Clique duas vezes para editar`} tabIndex={0} aria-label={`${view.sheet.headers[column]}: ${showValue(value) || 'vazio'}`} aria-readonly={formula} onDoubleClick={() => editCell(offset + index, column, value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); editCell(offset + index, column, value); } }}>{formula && <span className="wb-formula-mark">ƒ</span>}{showValue(value)}</td>; })}</tr>)}</tbody></table>{!filteredRows.length && <div className="wb-no-rows"><Search size={22} /><p>{search ? 'Nenhuma célula corresponde à busca nesta página.' : 'Esta aba não contém linhas após o cabeçalho.'}</p></div>}</div>
            <footer className="wb-grid-footer"><span><PencilLine size={13} />Duplo clique ou Enter para editar uma célula</span><div><span>{view.sheet.rowCount ? `${number(offset + 1)}–${number(Math.min(offset + PAGE_SIZE, view.sheet.rowCount))}` : '0'} de {number(view.sheet.rowCount)}{search && ` · ${number(filteredRows.length)} na busca`}</span><button className="wb-icon-button" aria-label="Página anterior" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}><ChevronLeft size={17} /></button><button className="wb-icon-button" aria-label="Próxima página" disabled={loading || offset + PAGE_SIZE >= view.sheet.rowCount} onClick={() => setOffset(offset + PAGE_SIZE)}><ChevronRight size={17} /></button></div></footer>
          </> : <div className="wb-viewer-loading"><FileSpreadsheet size={28} /><p>{error ? 'Selecione outro arquivo ou tente novamente.' : 'Selecione um arquivo para visualizar.'}</p>{error && <button className="wb-button" onClick={() => setRefresh((value) => value + 1)}>Tentar novamente</button>}</div>}
        </section>
      </div>
    </>}
    {dragging && <div className="wb-drop-overlay"><UploadCloud size={46} /><h3>Solte suas planilhas aqui</h3><p>XLSX ou CSV · até {uploadLimitMb} MB por arquivo</p></div>}
    {editing && view && <CellEditor cell={editing} workbookId={selectedId} sheet={view.sheet} onClose={() => setEditing(null)} onSaved={updated} notify={notify} />}
    {importing && view && <ImportDialog workbook={view.workbook} sheet={view.sheet} onClose={() => setImporting(false)} onImported={updated} notify={notify} />}
  </div>;
}

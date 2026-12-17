import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowDownToLine, ArrowRight, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Columns3, FileInput, FilePlus2, FileSpreadsheet, FolderOpen, History, Loader2, LockKeyhole, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PencilLine, Plus, RefreshCw, Rows3, Search, Table2, Trash2, UploadCloud, X } from 'lucide-react';
import { api, money, formatDate } from './api';
import './workbook.css';
import Select from './Select.jsx';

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
        const focusable = Array.from(box.current?.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href],textarea:not([disabled])') || []).filter((element) => element.getClientRects().length);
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

function CellEditor({ cell, workbook, sheet, onClose, onSaved, onRefresh, notify }) {
  const [type, setType] = useState(typeof cell.value === 'number' ? 'number' : typeof cell.value === 'boolean' ? 'boolean' : 'text');
  const [value, setValue] = useState(cell.value == null ? '' : typeof cell.value === 'number' ? cell.value.toLocaleString('pt-BR', { useGrouping: false, maximumSignificantDigits: 21 }) : String(cell.value));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const coordinate = `${columnLetter(cell.column)}${sheet.headerRow + cell.row + 2}`;
  async function save(event) {
    event.preventDefault(); setError('');
    let next = value;
    if (type === 'empty') next = null;
    if (type === 'boolean') next = value === 'true';
    if (type === 'number') {
      const trimmed = value.trim();
      if (!trimmed) return setError('Informe um número ou selecione Célula vazia.');
      if (!/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/.test(trimmed) && !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return setError('Informe um número válido. Exemplo: 12,50.');
      next = Number(trimmed.includes(',') || /^[+-]?[1-9]\d{0,2}(?:\.\d{3})+$/.test(trimmed) ? trimmed.replace(/\./g, '').replace(',', '.') : trimmed);
      if (!Number.isFinite(next)) return setError('Informe um número válido. Exemplo: 12,50.');
    }
    setBusy(true);
    try {
      const result = await api(`/api/workbooks/${workbook.id}/cell`, { method: 'PATCH', body: { expectedVersion: workbook.version, sheet: sheet.name, headerRow: sheet.headerRow, row: cell.row, column: cell.column, value: next } });
      await onSaved(result); notify(result.unchanged ? 'A célula já contém esse valor.' : `Célula ${coordinate} salva · versão ${result.workbook.version}.`); onClose();
    } catch (failure) { setError(failure.message); setConflict(failure.response?.code === 'VERSION_CONFLICT'); } finally { setBusy(false); }
  }
  return <Modal title={`Editar célula ${coordinate}`} subtitle={`${sheet.name} · ${sheet.headers[cell.column]}`} onClose={onClose} busy={busy}>
    <form onSubmit={save}>
      <div className="wb-modal-body wb-cell-form">
        <label>Tipo de valor<select value={type} onChange={(event) => { setType(event.target.value); if (event.target.value === 'boolean') setValue('true'); }}><option value="text">Texto</option><option value="number">Número</option><option value="boolean">Sim / não</option><option value="empty">Célula vazia</option></select></label>
        {type === 'boolean' ? <label>Valor<select value={value} onChange={(event) => setValue(event.target.value)}><option value="true">Sim</option><option value="false">Não</option></select></label> : type !== 'empty' && <label>Valor<input autoFocus value={value} onChange={(event) => setValue(event.target.value)} inputMode={type === 'number' ? 'decimal' : undefined} maxLength={32767} /></label>}
        <p className="wb-helper">Salvar cria uma versão no aplicativo. Para atualizar estoque ou registros, use “Usar na operação”. Textos começando por = continuam sendo texto; fórmulas não são calculadas aqui.</p>
        {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} />{error}</div>}
        {conflict && <p className="wb-helper">Seu texto permanece no campo acima para copiar. Atualize a planilha e selecione a célula novamente antes de aplicar a mudança.</p>}
      </div>
      <footer className="wb-modal-footer"><button type="button" className="wb-button" disabled={busy} onClick={onClose}>Cancelar</button>{conflict ? <button type="button" className="wb-button" onClick={() => { onClose(); onRefresh(); }}><RefreshCw size={16} />Fechar e atualizar</button> : <button className="wb-button wb-button-primary" disabled={busy}>{busy ? <Loader2 size={16} className="wb-spin" /> : <Check size={16} />}Salvar alteração</button>}</footer>
    </form>
  </Modal>;
}

function ImportDialog({ workbook, sheet, branches = [], defaultBranchId = 'main', onClose, onImported, notify }) {
  const [target, setTarget] = useState('inventory');
  const [mapping, setMapping] = useState(sheet.suggestedMapping?.inventory || {});
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const activeBranches = branches.filter((branch) => branch.active !== false);
  const branchOptions = activeBranches.length ? activeBranches : [{ id: 'main', name: 'Matriz' }];
  const [branchId, setBranchId] = useState(() => branchOptions.some((branch) => branch.id === defaultBranchId) ? defaultBranchId : branchOptions[0].id);
  const branchName = branchOptions.find((branch) => branch.id === branchId)?.name || 'Matriz';
  const definition = TARGETS[target];
  const ready = definition.required.every((field) => mapping[field] !== undefined && mapping[field] !== '' && mapping[field] !== -1);
  const updatesStock = target === 'inventory' && (preview?.warnings || []).some((warning) => warning.includes('substituirá'));
  function changeTarget(value) { setTarget(value); setMapping(sheet.suggestedMapping?.[value] || {}); setPreview(null); setError(''); setOverwrite(false); }
  function changeMapping(field, value) { setMapping((previous) => ({ ...previous, [field]: value === '' ? -1 : Number(value) })); setPreview(null); setOverwrite(false); }
  const payload = () => ({ expectedVersion: workbook.version, sheet: sheet.name, headerRow: sheet.headerRow, target, mapping, ...(target === 'inventory' ? { branchId } : {}) });
  async function validate() {
    setBusy(true); setError(''); setPreview(null); setOverwrite(false);
    try { setPreview(await api(`/api/workbooks/${workbook.id}/preview`, { method: 'POST', body: JSON.stringify(payload()) })); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  async function commit() {
    setBusy(true); setError('');
    try {
      const result = await api(`/api/workbooks/${workbook.id}/import`, { method: 'POST', body: { ...payload(), previewToken: preview.previewToken } });
      await onImported();
      notify(result.alreadyImported ? 'Este conteúdo já havia sido importado. Os registros foram preservados.' : `Importação concluída: ${number(result.imported)} criado(s), ${number(result.updated)} atualizado(s).`);
      onClose();
    } catch (failure) { setError(failure.message); if (failure.response?.code === 'PREVIEW_CHANGED') { setPreview(null); setOverwrite(false); } } finally { setBusy(false); }
  }
  const previewFields = Object.keys(definition.fields).filter((key) => preview?.rows.some((row) => row[key] !== undefined));
  return <Modal wide title="Importar para a operação" subtitle={`${workbook.name} · ${sheet.name}`} onClose={onClose} busy={busy}>
    <div className="wb-modal-body wb-import-body">
      <div className="wb-import-top"><div className="wb-step-label"><span>1</span><div><h3>Escolha o destino</h3><p>{definition.description}</p></div></div><select aria-label="Destino dos dados" value={target} disabled={busy} onChange={(event) => changeTarget(event.target.value)}>{Object.entries(TARGETS).map(([key, value]) => <option key={key} value={key}>{value.title}</option>)}</select></div>
      {target === 'inventory' && <div className="wb-import-branch"><label>Filial de destino<select value={branchId} disabled={busy} onChange={(event) => { setBranchId(event.target.value); setPreview(null); setOverwrite(false); }}>{branchOptions.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}{branch.id === 'main' ? ' · principal' : ''}</option>)}</select></label><p>As quantidades serão gravadas apenas em {branchName}. Os saldos das outras filiais serão preservados.</p></div>}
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
        {preview.rows.length > 0 && <><div className="wb-preview-table-wrap"><table className="wb-preview-table"><thead><tr><th>Linha</th><th>Ação</th>{target === 'inventory' && <th>Saldo atual · {branchName}</th>}{previewFields.map((field) => <th key={field}>{definition.fields[field]}</th>)}</tr></thead><tbody>{preview.rows.slice(0, 20).map((row) => <tr key={row._row}><td>{row._row}</td><td><span className={`wb-action-pill wb-action-${row._action}`}>{row._action === 'update' ? 'Atualizar' : row._action === 'skip' ? 'Já importado' : 'Criar'}</span></td>{target === 'inventory' && <td>{row._currentQuantity === undefined ? 'Novo item' : number(row._currentQuantity)}</td>}{previewFields.map((field) => <td key={field}>{['cost', 'salePrice', 'amount'].includes(field) && typeof row[field] === 'number' ? money(row[field]) : showValue(row[field])}</td>)}</tr>)}</tbody></table></div><p className="wb-helper">Prévia de {Math.min(20, preview.rows.length)} de {number(preview.validCount)} registros válidos. A importação considera todos os registros.</p></>}
        {updatesStock && !preview.alreadyImported && <label className="wb-overwrite-check"><input type="checkbox" checked={overwrite} disabled={busy} onChange={(event) => setOverwrite(event.target.checked)} /><span>Confirmo substituir o saldo dos códigos existentes em {branchName} pelas quantidades desta planilha.</span></label>}
      </section>}
      {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} />{error}</div>}
    </div>
    <footer className="wb-modal-footer wb-import-footer"><span>{preview?.alreadyImported ? 'Este conteúdo já está na operação.' : preview ? 'Importação validada no servidor' : 'Faça a validação antes de confirmar.'}</span><div><button className="wb-button" onClick={onClose} disabled={busy}>Cancelar</button>{!preview ? <button className="wb-button wb-button-primary" disabled={!ready || busy} onClick={validate}>{busy ? <Loader2 size={16} className="wb-spin" /> : <CheckCircle2 size={16} />}Validar importação</button> : <><button className="wb-button" disabled={busy} onClick={validate}>Revalidar</button><button className="wb-button wb-button-primary" disabled={busy || preview.invalidCount > 0 || !preview.validCount || preview.alreadyImported || (updatesStock && !overwrite)} onClick={commit}>{busy ? <Loader2 size={16} className="wb-spin" /> : <ArrowRight size={16} />}Importar {number(preview.validCount)} registros</button></>}</div></footer>
  </Modal>;
}

const TEMPLATES = [
  { id: 'blank', title: 'Em branco', detail: 'Defina suas próprias colunas.' },
  { id: 'inventory', title: 'Estoque', detail: 'Código, saldos, custo e preço.' },
  { id: 'customers', title: 'Clientes', detail: 'Nome, documento e contatos.' },
  { id: 'records', title: 'Registros', detail: 'Datas, receitas e despesas.' }
];

function CreateWorkbookDialog({ onClose, onCreated }) {
  const [name, setName] = useState('Nova planilha');
  const [template, setTemplate] = useState('blank');
  const [rows, setRows] = useState(10), [columns, setColumns] = useState(4);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function create(event) {
    event.preventDefault(); setBusy(true); setError('');
    try { const result = await api('/api/workbooks/create', { method: 'POST', body: { name, template, rows: Number(rows), columns: Number(columns) } }); await onCreated(result); onClose(); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  return <Modal title="Criar planilha" subtitle="Comece em branco ou use um modelo. Os dados ficam salvos no aplicativo." onClose={onClose} busy={busy}>
    <form onSubmit={create}><div className="wb-modal-body wb-create-body">
      <label>Nome da planilha<input required maxLength={150} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>
      <fieldset className="wb-template-options"><legend>Começar com</legend>{TEMPLATES.map((item) => <label key={item.id} className={template === item.id ? 'is-selected' : ''}><input type="radio" name="wb-template" value={item.id} checked={template === item.id} disabled={busy} onChange={() => setTemplate(item.id)} /><span><strong>{item.title}</strong><small>{item.detail}</small></span></label>)}</fieldset>
      <div className="wb-form-row"><label>Linhas iniciais<input required type="number" min="0" max="20000" value={rows} disabled={busy} onChange={(event) => setRows(event.target.value)} /></label>{template === 'blank' && <label>Colunas<input required type="number" min="1" max="100" value={columns} disabled={busy} onChange={(event) => setColumns(event.target.value)} /></label>}</div>
      <p className="wb-helper">Os modelos começam vazios. Você pode editar cabeçalhos, adicionar linhas e criar outras abas depois.</p>
      {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={16} />{error}</div>}
    </div><footer className="wb-modal-footer"><button type="button" className="wb-button" disabled={busy} onClick={onClose}>Cancelar</button><button className="wb-button wb-button-primary" disabled={busy || !name.trim()}>{busy ? <Loader2 size={16} className="wb-spin" /> : <FilePlus2 size={16} />}Criar planilha</button></footer></form>
  </Modal>;
}

function StructureDialog({ context, onClose, onSaved, onRefresh, notify }) {
  const { action, workbook, sheet, selection } = context;
  const rowSelected = Number.isInteger(selection?.row), columnSelected = Number.isInteger(selection?.column);
  const suggestedName = action === 'renameSheet' ? sheet.name : action === 'renameHeader' ? sheet.headers[selection.column] : action === 'addSheet' ? `Aba ${workbook.sheets.length + 1}` : '';
  const [name, setName] = useState(suggestedName), [template, setTemplate] = useState('blank');
  const [count, setCount] = useState(1), [position, setPosition] = useState('end');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [conflict, setConflict] = useState(false);
  const destructive = action.startsWith('delete');
  const titles = { insertRows: 'Adicionar linhas', deleteRows: 'Remover linha', insertColumns: 'Adicionar coluna', deleteColumns: 'Remover coluna', addSheet: 'Nova aba', renameSheet: 'Renomear aba', deleteSheet: 'Remover aba', renameHeader: 'Editar cabeçalho' };
  const humanRow = sheet.headerRow + (selection?.row || 0) + 2;
  const names = ['insertColumns', 'addSheet', 'renameSheet', 'renameHeader'];
  async function save(event) {
    event.preventDefault(); setBusy(true); setError('');
    const body = { expectedVersion: workbook.version, sheet: sheet.name, action };
    if (action === 'insertRows') { body.count = Number(count); body.index = position === 'end' ? sheet.rowCount : selection.row + (position === 'after' ? 1 : 0); }
    if (action === 'deleteRows') { body.index = selection.row; body.count = 1; }
    if (action === 'insertColumns') { body.headers = [name]; body.index = position === 'end' ? sheet.columnCount : selection.column + (position === 'after' ? 1 : 0); }
    if (action === 'deleteColumns') { body.index = selection.column; body.count = 1; }
    if (action === 'renameHeader') { body.index = selection.column; body.name = name; }
    if (action === 'renameSheet') body.name = name;
    if (action === 'addSheet') { body.name = name; body.template = template; body.rows = 10; }
    try {
      const result = await api(`/api/workbooks/${workbook.id}/structure`, { method: 'POST', body });
      await onSaved(result); notify(result.unchanged ? 'A planilha já está assim.' : `Alteração salva · versão ${result.workbook.version}.`); onClose();
    } catch (failure) { setError(failure.message); setConflict(failure.response?.code === 'VERSION_CONFLICT'); } finally { setBusy(false); }
  }
  return <Modal title={titles[action]} subtitle={`${workbook.name} · ${sheet.name}`} onClose={onClose} busy={busy}>
    <form onSubmit={save}><div className="wb-modal-body wb-cell-form">
      {names.includes(action) && <label>{action === 'insertColumns' || action === 'renameHeader' ? 'Nome da coluna' : 'Nome da aba'}<input required maxLength={action === 'addSheet' || action === 'renameSheet' ? 31 : 250} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>}
      {action === 'addSheet' && <label>Modelo<select value={template} disabled={busy} onChange={(event) => setTemplate(event.target.value)}>{TEMPLATES.map((item) => <option value={item.id} key={item.id}>{item.title}</option>)}</select></label>}
      {action === 'insertRows' && <label>Quantidade de linhas<input required type="number" min="1" max={Math.max(1, 20000 - sheet.rowCount - sheet.headerRow)} value={count} disabled={busy} onChange={(event) => setCount(event.target.value)} /></label>}
      {(action === 'insertRows' || action === 'insertColumns') && <label>Posição<select value={position} disabled={busy} onChange={(event) => setPosition(event.target.value)}><option value="end">No final da aba</option>{(action === 'insertRows' ? rowSelected : columnSelected) && <><option value="before">Antes {action === 'insertRows' ? `da linha ${humanRow}` : `da coluna ${columnLetter(selection.column)}`}</option><option value="after">Depois {action === 'insertRows' ? `da linha ${humanRow}` : `da coluna ${columnLetter(selection.column)}`}</option></>}</select></label>}
      {destructive && <div className="wb-removal-review"><Trash2 size={24} /><p>{action === 'deleteRows' ? `Remover a linha ${humanRow} e todos os valores nela?` : action === 'deleteColumns' ? `Remover a coluna ${columnLetter(selection.column)} · ${sheet.headers[selection.column]} e seus valores em todas as linhas?` : `Remover a aba “${sheet.name}” e todas as suas células?`}</p><small>Esta ação altera apenas a planilha. Registros já importados na operação permanecem. A versão anterior fica disponível no histórico.</small></div>}
      {!destructive && <p className="wb-helper">A alteração será salva imediatamente como uma nova versão da planilha.</p>}
      {workbook.source === 'upload' && ['insertRows', 'deleteRows', 'insertColumns', 'deleteColumns', 'renameSheet', 'deleteSheet'].includes(action) && <div className="wb-alert wb-alert-warning"><AlertCircle size={16} /><span>A cópia editada terá células e abas. Formatação avançada, gráficos e mesclagens não serão reproduzidos. Você poderá baixar o original intacto.</span></div>}
      {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={16} />{error}</div>}
    </div><footer className="wb-modal-footer"><button type="button" className="wb-button" disabled={busy} onClick={onClose}>Cancelar</button>{conflict ? <button type="button" className="wb-button" onClick={() => { onClose(); onRefresh(); }}><RefreshCw size={16} />Atualizar planilha</button> : <button className={`wb-button ${destructive ? 'wb-button-danger' : 'wb-button-primary'}`} disabled={busy}>{busy ? <Loader2 size={16} className="wb-spin" /> : destructive ? <Trash2 size={16} /> : <Check size={16} />}{destructive ? 'Remover' : 'Salvar alteração'}</button>}</footer></form>
  </Modal>;
}

function VersionsDialog({ workbook, onClose }) {
  const [history, setHistory] = useState(null), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true; setHistory(null); setError('');
    api(`/api/workbooks/${workbook.id}/versions`).then((result) => { if (active) setHistory(result); }).catch((failure) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [workbook.id, retry]);
  return <Modal title="Histórico de versões" subtitle={workbook.name} onClose={onClose}>
    <div className="wb-modal-body"><p className="wb-helper wb-history-help">Cada edição confirmada é salva automaticamente. As últimas {history?.historyLimit || 20} versões ficam disponíveis para download. O arquivo original é preservado separadamente.</p>
      {!history && !error && <div className="wb-history-loading" role="status"><Loader2 size={20} className="wb-spin" />Carregando versões…</div>}
      {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={16} /><span>{error}</span><button className="wb-text-button" onClick={() => setRetry((value) => value + 1)}>Tentar novamente</button></div>}
      {history && <ol className="wb-versions">{history.versions.map((version) => <li key={version.version}><span className="wb-version-number">v{version.version}</span><div><strong>{version.description}{version.version === history.currentVersion && <span className="wb-current-version">Atual</span>}</strong><small>{formatDate(version.savedAt, true)}</small>{version.needsRecalculation && <small>Fórmulas sem recálculo</small>}</div><a className="wb-icon-button" aria-label={`Baixar versão ${version.version}`} href={`/api/workbooks/${workbook.id}/download?version=${version.version}`}><ArrowDownToLine size={18} /></a></li>)}</ol>}
    </div><footer className="wb-modal-footer wb-history-footer"><a className="wb-button" href={`/api/workbooks/${workbook.id}/download`}><ArrowDownToLine size={16} />{workbook.source === 'created' ? 'Arquivo inicial' : 'Arquivo original'}</a><button className="wb-button" onClick={onClose}>Fechar</button></footer>
  </Modal>;
}

export default function WorkbookView({ workbooks = [], reload, notify, initialWorkbookId = '', onConsumed, uploadLimitMb = 20, branches = [], defaultBranchId = 'main', onAnalyze }) {
  const [selectedId, setSelectedId] = useState(''), [sheetName, setSheetName] = useState('');
  const [ribbonTab,setRibbonTab]=useState('home'),[cellDraft,setCellDraft]=useState(''),[cellDirty,setCellDirty]=useState(false);
  const formulaRef=useRef(null),quickSaveRef=useRef(false);
  const [headerInput, setHeaderInput] = useState('1'), [offset, setOffset] = useState(0), [search, setSearch] = useState('');
  const [view, setView] = useState(null), [loading, setLoading] = useState(false), [uploading, setUploading] = useState(false), [mutating, setMutating] = useState(false);
  const [error, setError] = useState(''), [dragging, setDragging] = useState(false), [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(null), [importing, setImporting] = useState(null), [creating, setCreating] = useState(false), [structureDialog, setStructureDialog] = useState(null), [historyFor, setHistoryFor] = useState(null);
  const [libraryOpen, setLibraryOpen] = useState(false), [selection, setSelection] = useState(null), [localMetadata, setLocalMetadata] = useState([]);
  const inputRef = useRef(null), gridRef = useRef(null), menuRef = useRef(null), libraryToggleRef = useRef(null);
  const dragDepth = useRef(0), consumedWorkbook = useRef('');
  const library = useMemo(() => {
    const map = new Map(workbooks.map((workbook) => [workbook.id, workbook]));
    for (const workbook of localMetadata) if (!map.has(workbook.id) || map.get(workbook.id).version <= workbook.version) map.set(workbook.id, workbook);
    return [...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [workbooks, localMetadata]);
  const selectedWorkbook = library.find((workbook) => workbook.id === selectedId);
  const busy = loading || mutating;
  const mergeMetadata = (workbook) => { if (workbook) setLocalMetadata((previous) => [...previous.filter((item) => item.id !== workbook.id), workbook]); };
  useEffect(() => { if (!selectedId && !initialWorkbookId && library.length) setSelectedId(library[0].id); }, [library, selectedId, initialWorkbookId]);
  useEffect(() => {
    if (!initialWorkbookId) { consumedWorkbook.current = ''; return; }
    if (consumedWorkbook.current === initialWorkbookId) return;
    consumedWorkbook.current = initialWorkbookId; chooseWorkbook(initialWorkbookId); onConsumed?.();
  }, [initialWorkbookId, onConsumed]);
  useEffect(() => {
    if (!selectedId) { setView(null); return; }
    let active = true; setLoading(true); setError('');
    const query = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    if (sheetName) query.set('sheet', sheetName);
    api(`/api/workbooks/${selectedId}?${query}`).then((result) => {
      if (!active) return;
      setView(result); setHeaderInput(String(result.sheet.headerRow + 1));
      setSelection((previous) => {
        if (previous && (previous.row === null || (previous.row >= offset && previous.row < offset + result.sheet.rows.length)) && (previous.column === null || previous.column < result.sheet.columnCount)) return previous;
        return result.sheet.columnCount ? { row: result.sheet.rows.length ? offset : null, column: 0 } : null;
      });
    }).catch((failure) => { if (active) setError(failure.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [selectedId, sheetName, offset, refresh, selectedWorkbook?.version]);
  const filteredRows = useMemo(() => (view?.sheet.rows || []).map((row, index) => ({ row, index })).filter(({ row }) => !search || row.some((value) => showValue(value).toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR')))), [view, search]);
  const formulas = useMemo(() => new Set((view?.sheet.formulaCells || []).map((cell) => `${cell.row}:${cell.column}`)), [view]);
  const selectedValue = selection && selection.row !== null && selection.column !== null ? view?.sheet.rows[selection.row - offset]?.[selection.column] : undefined;
  const selectedIsFormula = selection && formulas.has(`${selection.row}:${selection.column}`);
  const selectedCoordinate = selection && selection.column !== null ? `${columnLetter(selection.column)}${selection.row !== null && view ? view.sheet.headerRow + selection.row + 2 : ''}` : selection?.row != null && view ? `Linha ${view.sheet.headerRow + selection.row + 2}` : '';
  useEffect(()=>{setCellDraft(showValue(selectedValue));setCellDirty(false);},[selectedCoordinate,selectedValue]);
  function closeLibrary() { setLibraryOpen(false); libraryToggleRef.current?.focus(); }
  function chooseWorkbook(id) { setSelectedId(id); setView(null); setSheetName(''); setOffset(0); setSearch(''); setSelection(null); setLibraryOpen(false); setEditing(null); setImporting(null); setStructureDialog(null); }
  function chooseSheet(name) { setView(null); setSheetName(name); setOffset(0); setSearch(''); setSelection(null); }
  async function syncApp() { try { await reload?.(); } catch { notify('A planilha está salva. Atualize o painel para sincronizar a lista.', 'info'); } }
  function refreshView() { setLoading(true); setRefresh((value) => value + 1); }
  async function updated(result) {
    if (result?.workbook) {
      mergeMetadata(result.workbook);
      const nextSheetName = result.sheet || view?.sheet.name;
      const nextSheet = result.workbook.sheets.find((sheet) => sheet.name === nextSheetName) || result.workbook.sheets[0];
      if (nextSheet) {
        setSheetName(nextSheet.name);
        if (result.focusRow !== undefined) { setOffset(Math.floor(result.focusRow / PAGE_SIZE) * PAGE_SIZE); setSelection({ row: result.focusRow, column: Math.max(0, selection?.column || 0) }); setSearch(''); }
        else if (nextSheet.name !== view?.sheet.name) { setOffset(0); setSelection(null); setSearch(''); }
        else setOffset((previous) => Math.min(previous, Math.floor(Math.max(0, nextSheet.rowCount - 1) / PAGE_SIZE) * PAGE_SIZE));
        if (result.focusColumn !== undefined) setSelection((previous) => ({ row: previous?.row ?? null, column: result.focusColumn }));
      }
    }
    refreshView(); await syncApp();
  }
  async function created(result) { mergeMetadata(result.workbook); chooseWorkbook(result.workbook.id); await syncApp(); notify(`“${result.workbook.name}” criada. Selecione uma célula para começar.`); }
  async function upload(files) {
    if (uploading || !files?.length) return;
    setUploading(true); setError(''); let first = null, completed = 0; const failures = [];
    for (const file of Array.from(files)) {
      if (!/\.(xlsx|csv)$/i.test(file.name)) { failures.push(`${file.name}: use XLSX ou CSV.`); continue; }
      if (file.size > uploadLimitMb * 1024 * 1024) { failures.push(`${file.name}: excede o limite de ${uploadLimitMb} MB.`); continue; }
      try { const body = new FormData(); body.append('file', file); const result = await api('/api/workbooks', { method: 'POST', body }); mergeMetadata(result.workbook); first ||= result.workbook.id; completed++; }
      catch (failure) { failures.push(`${file.name}: ${failure.message}`); }
    }
    if (completed) { chooseWorkbook(first); await syncApp(); notify(`${completed === 1 ? 'Planilha recebida' : `${completed} planilhas recebidas`}. Você já pode editar as células.`); }
    setUploading(false); if (inputRef.current) inputRef.current.value = '';
    if (failures.length) { setError(failures.join(' ')); notify(failures[0], 'error'); }
  }
  function openCellDialog(row, column, value) {
    if (busy || !view) return;
    if (formulas.has(`${row}:${column}`)) return notify('Esta célula mostra o resultado salvo de uma fórmula. Edite e recalcule no Excel.', 'info');
    setEditing({ cell: { row, column, value }, workbook: view.workbook, sheet: view.sheet });
  }
  function editCell(row,column,value){if(busy||!view)return;if(formulas.has(row+':'+column))return notify('Fórmula importada: recalcule no Excel.','info');setSelection({row,column});setCellDraft(showValue(value));setCellDirty(false);requestAnimationFrame(()=>{formulaRef.current?.focus();formulaRef.current?.select();});}
  function draftValue(raw){const trimmed=String(raw).trim();if(trimmed==='')return null;if(trimmed.startsWith("'"))return trimmed.slice(1);if(/^[+-]?(?:0|[1-9]\d*)(?:[,.]\d+)?$/.test(trimmed)){const result=Number(trimmed.replace(',','.'));if(Number.isFinite(result))return result;}if(trimmed==='VERDADEIRO')return true;if(trimmed==='FALSO')return false;return raw;}
  async function quickSave(value=draftValue(cellDraft)){
    if(busy||!canEdit||quickSaveRef.current)return;quickSaveRef.current=true;setMutating(true);setError('');
    try{const result=await api('/api/workbooks/'+selectedId+'/cell',{method:'PATCH',body:{expectedVersion:view.workbook.version,sheet:view.sheet.name,headerRow:view.sheet.headerRow,row:selection.row,column:selection.column,value}});setCellDirty(false);await updated(result);notify('Célula salva · versão '+result.workbook.version+'.');}catch(failure){setError(failure.message);}finally{quickSaveRef.current=false;setMutating(false);}
  }
  async function pasteCells(event,row,column){
    const raw=event.clipboardData?.getData('text/plain');if(raw===undefined||!view||busy||raw==='')return;event.preventDefault();
    const lines=raw.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n'),cells=[];
    lines.forEach((line,r)=>line.split('\t').forEach((value,c)=>cells.push({row:row+r,column:column+c,value:draftValue(value)})));
    if(cells.length>5000)return notify('Cole até 5.000 células por vez.','error');
    setMutating(true);setError('');try{const result=await api('/api/workbooks/'+selectedId+'/cells',{method:'PATCH',body:{expectedVersion:view.workbook.version,sheet:view.sheet.name,headerRow:view.sheet.headerRow,cells}});await updated(result);notify(cells.length+' célula(s) coladas.');}catch(failure){setError(failure.message);}finally{setMutating(false);}
  }
  function openStructure(action) { if (!view || busy) return; menuRef.current?.removeAttribute('open'); setStructureDialog({ action, workbook: view.workbook, sheet: view.sheet, selection: selection ? { ...selection } : null }); }
  async function mutateStructure(options) {
    if (!view || busy) return; setMutating(true); setError('');
    try { const result = await api(`/api/workbooks/${selectedId}/structure`, { method: 'POST', body: { expectedVersion: view.workbook.version, sheet: view.sheet.name, ...options } }); await updated(result); notify(`Alteração salva · versão ${result.workbook.version}.`); }
    catch (failure) { setError(failure.message); } finally { setMutating(false); }
  }
  function applyHeader(event) {
    event.preventDefault(); const value = Number(headerInput);
    if (!Number.isInteger(value) || value < 1) return notify('Informe o número da linha do cabeçalho.', 'error');
    setOffset(0); setSelection(null); mutateStructure({ action: 'setHeaderRow', headerRow: value - 1 });
  }
  function cellKey(event, row, column, value) {
    if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); editCell(row, column, value); return; }
    if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();if(!formulas.has(row+':'+column)){setSelection({row,column});quickSave(null);}return;}
    if(event.key.length===1&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!formulas.has(row+':'+column)){event.preventDefault();setSelection({row,column});setCellDraft(event.key);setCellDirty(true);requestAnimationFrame(()=>formulaRef.current?.focus());return;}
    const shifts = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (!shifts[event.key]) return;
    event.preventDefault();
    const visibleRows = filteredRows.map((entry) => offset + entry.index);
    const nextRow = visibleRows[Math.max(0, Math.min(visibleRows.length - 1, visibleRows.indexOf(row) + shifts[event.key][0]))];
    const nextColumn = Math.max(0, Math.min(view.sheet.columnCount - 1, column + shifts[event.key][1]));
    const cell = gridRef.current?.querySelector(`[data-wb-row="${nextRow}"][data-wb-column="${nextColumn}"]`);
    if (cell) { setSelection({ row: nextRow, column: nextColumn }); cell.focus({ preventScroll: true }); cell.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  }
  const canEdit = selection?.row !== null && selection?.row !== undefined && selection?.column !== null && selection?.column !== undefined && !selectedIsFormula;
  const tabRow = filteredRows.some(({ index }) => offset + index === selection?.row) ? selection.row : offset + (filteredRows[0]?.index || 0);
  const tabColumn = selection?.column ?? 0;
  const empty = !library.length && !selectedId;
  return <div className={`wb-page ${dragging ? 'wb-is-dragging' : ''}`} onDragEnter={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth.current++; setDragging(true); } }} onDragLeave={(event) => { if (event.dataTransfer.types.includes('Files')) { dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); } }} onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={(event) => { event.preventDefault(); dragDepth.current = 0; setDragging(false); upload(event.dataTransfer.files); }}>
    <input className="wb-sr-only" ref={inputRef} type="file" accept=".xlsx,.csv" multiple onChange={(event) => upload(event.target.files)} aria-label="Selecionar planilhas" />
    <div className="wb-section-heading"><div><span className="wb-eyebrow">DADOS DA OFICINA</span><h2>Planilhas</h2><p>Crie, edite e organize seus dados. Cada alteração fica salva em uma nova versão.</p></div><div className="wb-heading-actions"><button className="wb-button" disabled={uploading} onClick={() => inputRef.current?.click()}>{uploading ? <Loader2 size={17} className="wb-spin" /> : <UploadCloud size={17} />}{uploading ? 'Recebendo…' : 'Carregar arquivo'}</button><button className="wb-button wb-button-primary" onClick={() => setCreating(true)}><Plus size={17} />Nova planilha</button></div></div>
    {error && <div className="wb-alert wb-alert-error" role="alert"><AlertCircle size={17} /><span>{error}</span>{selectedId && <button className="wb-text-button" disabled={busy} onClick={refreshView}>Atualizar</button>}<button className="wb-icon-button" aria-label="Fechar mensagem de erro" onClick={() => setError('')}><X size={16} /></button></div>}
    {empty ? <section className="wb-empty"><div className="wb-empty-visual"><div className="wb-empty-mini-card"><span /><span /><span /><span /></div><div className="wb-empty-file"><FileSpreadsheet size={43} strokeWidth={1.35} /></div><div className="wb-empty-spark"><Plus size={16} /></div></div><span className="wb-eyebrow">SEU ESPAÇO DE TRABALHO</span><h3>Uma nova planilha.<br />Do seu jeito.</h3><p>Comece em branco, escolha um modelo ou carregue um Excel. Edite células, linhas, colunas e abas sem sair da oficina.</p><div className="wb-empty-actions"><button className="wb-button wb-button-primary" onClick={() => setCreating(true)}><FilePlus2 size={18} />Criar minha primeira planilha</button><button className="wb-button" disabled={uploading} onClick={() => inputRef.current?.click()}><UploadCloud size={18} />Carregar arquivo</button></div><span className="wb-file-hint">XLSX ou CSV · até {uploadLimitMb} MB por arquivo</span><div className="wb-empty-benefits"><span><History size={16} />Histórico de versões</span><span><Columns3 size={16} />Edição de colunas</span><span><FileInput size={16} />Prévia antes de importar</span></div></section> : <>
      <div className="wb-library-bar"><button ref={libraryToggleRef} className={`wb-button wb-library-toggle ${libraryOpen ? 'is-active' : ''}`} aria-expanded={libraryOpen} aria-controls="wb-file-library" onClick={() => { menuRef.current?.removeAttribute('open'); setLibraryOpen((value) => !value); }}>{libraryOpen ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}<span>Arquivos</span><b>{library.length}</b></button><label className="wb-workbook-select"><span className="wb-sr-only">Planilha aberta</span><FileSpreadsheet size={18} /><Select value={selectedId} aria-label="Planilha aberta" onChange={(event) => chooseWorkbook(event.target.value)}>{!selectedId && <option value="">Selecionar planilha</option>}{library.map((workbook) => <option key={workbook.id} value={workbook.id}>{workbook.name}</option>)}</Select></label><span className="wb-library-hint">{libraryOpen ? 'Escolha uma planilha na biblioteca' : 'Biblioteca recolhida para ampliar sua planilha'}</span></div>
      <div className="wb-workspace wb-editor-workspace">
        {libraryOpen && <><button className="wb-library-scrim" onClick={closeLibrary} tabIndex={-1} aria-label="Recolher biblioteca" /><aside id="wb-file-library" className="wb-file-sidebar" aria-label="Biblioteca de planilhas" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); closeLibrary(); } }}><div className="wb-file-sidebar-title"><h3>Meus arquivos</h3><button className="wb-icon-button" onClick={closeLibrary} aria-label="Recolher biblioteca"><X size={18} /></button></div><div className="wb-file-list">{library.map((workbook) => <button key={workbook.id} className={`wb-file-item ${workbook.id === selectedId ? 'is-active' : ''}`} onClick={() => chooseWorkbook(workbook.id)}><span className="wb-file-symbol"><FileSpreadsheet size={21} /></span><span className="wb-file-copy"><strong title={workbook.name}>{workbook.name}</strong><span>{workbook.sheets.length} {workbook.sheets.length === 1 ? 'aba' : 'abas'} · v{workbook.version}</span><small>{workbook.source === 'created' ? 'Criada no app' : fileSize(workbook.size)} · {formatDate(workbook.createdAt)}</small></span></button>)}</div><button className="wb-button" onClick={() => { setLibraryOpen(false); setCreating(true); }}><Plus size={16} />Nova planilha</button></aside></>}
        <section className="wb-viewer" aria-label="Editor da planilha">
          {loading && !view ? <div className="wb-viewer-loading"><Loader2 className="wb-spin" size={26} /><p>Abrindo sua planilha…</p></div> : view ? <>
            <div className="wb-viewer-head"><div><span className="wb-file-type">{view.workbook.source === 'created' ? 'CRIADA NO APLICATIVO' : view.workbook.name.toLowerCase().endsWith('.csv') ? 'CSV' : 'EXCEL'}</span><h3 title={view.workbook.name}>{view.workbook.name}</h3><p className="wb-save-status" role="status" title={`Última versão: ${formatDate(view.workbook.updatedAt || view.workbook.createdAt, true)}`}>{busy ? <><Loader2 size={13} className="wb-spin" />{mutating ? 'Salvando…' : 'Atualizando…'}</> : <><CheckCircle2 size={13} />Salvo · versão {view.workbook.version}</>}<span>· {number(view.sheet.rowCount)} linhas · {view.sheet.columnCount} colunas</span></p></div><div className="wb-viewer-actions"><button className="wb-icon-button" disabled={busy} title="Histórico e arquivo original" aria-label="Histórico de versões" onClick={() => setHistoryFor(view.workbook)}><History size={18} /></button><a className={`wb-button wb-button-small ${busy ? 'is-disabled' : ''}`} aria-disabled={busy} tabIndex={busy ? -1 : 0} onClick={(event) => { if (busy) event.preventDefault(); }} href={`/api/workbooks/${selectedId}/download?version=current`}><ArrowDownToLine size={16} />Baixar XLSX</a><button className="wb-button wb-button-primary wb-button-small" disabled={busy || !view.sheet.rowCount} onClick={() => setImporting({ workbook: view.workbook, sheet: view.sheet })}>Usar na operação<ArrowRight size={15} /></button></div></div>
            {view.workbook.warning && <div className="wb-formula-warning"><AlertCircle size={16} /><span>{view.workbook.warning}</span></div>}
            {view.workbook.structureLocked && <div className="wb-structure-note"><LockKeyhole size={14} /><span>Esta pasta contém fórmulas. Linhas, colunas e nomes de abas são alterados no Excel para preservar as referências.</span></div>}
            {view.workbook.layoutWarning && <details className="wb-layout-note"><summary>Sobre a cópia editada</summary><p>{view.workbook.layoutWarning}</p></details>}
            <div className="wb-ribbon-tabs" role="tablist" aria-label="Faixa de opções">{[['home','Página Inicial'],['insert','Inserir'],['data','Dados'],['file','Arquivo']].map(([id,label])=><button role="tab" aria-selected={ribbonTab===id} className={ribbonTab===id?'is-active':''} key={id} onClick={()=>setRibbonTab(id)}>{label}</button>)}</div>
            <div className="wb-ribbon" role="tabpanel" aria-label="Ferramentas da planilha">
            {ribbonTab==='home'&&<><div className="wb-ribbon-group"><div><button className="wb-button wb-button-small" disabled={busy||!canEdit} onClick={()=>editCell(selection.row,selection.column,selectedValue)}><PencilLine size={16}/>Editar célula</button><button className="wb-button wb-button-small" disabled={busy||!canEdit} onClick={()=>openCellDialog(selection.row,selection.column,selectedValue)}>Tipo de valor</button><button className="wb-button wb-button-small" disabled={busy||!canEdit} onClick={()=>quickSave(null)}><Trash2 size={15}/>Limpar conteúdo</button></div><small>Edição</small></div><div className="wb-ribbon-group"><div><button className="wb-button wb-button-small" disabled={busy||view.workbook.structureLocked} onClick={()=>openStructure('insertRows')}><Rows3 size={16}/>Adicionar linha</button><button className="wb-button wb-button-small" disabled={busy||view.workbook.structureLocked} onClick={()=>openStructure('insertColumns')}><Columns3 size={16}/>Adicionar coluna</button></div><small>Células</small></div><div className="wb-ribbon-group"><div><button className="wb-button wb-button-small" disabled={busy||view.workbook.structureLocked||selection?.row==null} onClick={()=>openStructure('deleteRows')}>Excluir linha</button><button className="wb-button wb-button-small" disabled={busy||view.workbook.structureLocked||selection?.column==null||view.sheet.columnCount<=1} onClick={()=>openStructure('deleteColumns')}>Excluir coluna</button></div><small>Excluir seleção</small></div></>}
            {ribbonTab==='insert'&&<><div className="wb-ribbon-group"><div><button className="wb-button" disabled={busy||view.workbook.structureLocked} onClick={()=>openStructure('insertRows')}><Rows3 size={17}/>Linhas</button><button className="wb-button" disabled={busy||view.workbook.structureLocked} onClick={()=>openStructure('insertColumns')}><Columns3 size={17}/>Colunas</button><button className="wb-button" disabled={busy||view.workbook.sheets.length>=30} onClick={()=>openStructure('addSheet')}><Plus size={17}/>Nova aba</button></div><small>Inserir na pasta de trabalho</small></div><div className="wb-ribbon-group"><div><button className="wb-button" disabled={busy||view.workbook.structureLocked} onClick={()=>openStructure('renameSheet')}>Renomear aba</button><button className="wb-button" disabled={busy||view.workbook.structureLocked||view.workbook.sheets.length<=1} onClick={()=>openStructure('deleteSheet')}>Excluir aba</button></div><small>Aba atual</small></div></>}
            {ribbonTab==='data'&&<><div className="wb-ribbon-group"><div><button className="wb-button" disabled={busy||selection?.column==null||view.sheet.formulaHeaders?.includes(selection.column)} onClick={()=>openStructure('renameHeader')}>Editar cabeçalho</button><button className="wb-button" disabled={busy||!view.sheet.rowCount} onClick={()=>setImporting({workbook:view.workbook,sheet:view.sheet})}><FileInput size={17}/>Usar na operação</button>{onAnalyze&&<button className="wb-button" disabled={busy} onClick={()=>onAnalyze(selectedId)}>Analisar com agente <ArrowRight size={15}/></button>}</div><small>Conferir e integrar</small></div></>}
            {ribbonTab==='file'&&<><div className="wb-ribbon-group"><div><button className="wb-button" onClick={()=>setCreating(true)}><FilePlus2 size={17}/>Nova planilha</button><button className="wb-button" onClick={()=>inputRef.current?.click()}><UploadCloud size={17}/>Abrir arquivo</button><button className="wb-button" disabled={busy} onClick={()=>setHistoryFor(view.workbook)}><History size={17}/>Histórico</button><a className="wb-button" href={'/api/workbooks/'+selectedId+'/download?version=original'}>Arquivo original</a><a className="wb-button" href={'/api/workbooks/'+selectedId+'/download?version=current'}><ArrowDownToLine size={17}/>Baixar XLSX</a></div><small>Arquivo e versões</small></div></>}
            </div>
            <form className="wb-formula-bar" onSubmit={event=>{event.preventDefault();quickSave();}}><span className="wb-cell-coordinate">{selectedCoordinate||'—'}</span><span className="wb-fx">ƒx</span><input ref={formulaRef} aria-label="Valor da célula" disabled={busy||!canEdit} value={cellDraft} placeholder={selectedIsFormula?'Fórmula importada · somente leitura':'Selecione uma célula ou digite aqui'} maxLength={32767} onChange={event=>{setCellDraft(event.target.value);setCellDirty(true);}} onKeyDown={event=>{if(event.key==='Escape'){setCellDraft(showValue(selectedValue));setCellDirty(false);formulaRef.current?.blur();}}}/><button type="button" className="wb-icon-button" aria-label="Cancelar edição da célula" disabled={!cellDirty||busy} onClick={()=>{setCellDraft(showValue(selectedValue));setCellDirty(false);}}><X size={16}/></button><button className="wb-icon-button" aria-label="Salvar célula" disabled={busy||!canEdit||!cellDirty}><Check size={17}/></button></form>
            <div className="wb-grid-toolbar"><label className="wb-search"><Search size={15} /><input value={search} onChange={(event) => { setSearch(event.target.value); setSelection(null); }} placeholder="Buscar nesta página" aria-label="Buscar nesta página" /></label><form className="wb-header-control" onSubmit={applyHeader}><label htmlFor="wb-header-row">Cabeçalho na linha</label><input id="wb-header-row" type="number" min="1" max={view.sheet.headerRow + view.sheet.rowCount + 1} value={headerInput} onChange={(event) => setHeaderInput(event.target.value)} /><button type="submit" disabled={busy || Number(headerInput) === view.sheet.headerRow + 1} title="Salvar linha de cabeçalho">Salvar</button></form></div>
            <div ref={gridRef} className={`wb-grid-scroll ${busy ? 'wb-grid-loading' : ''}`} aria-busy={busy}><table className="wb-grid" aria-label={`Células da aba ${view.sheet.name}`} style={{ minWidth: Math.max(500, view.sheet.columnCount * 145 + 44) }}><thead><tr className="wb-column-letters"><th aria-label="Linhas" />{view.sheet.headers.map((_, index) => <th key={index} className={selection?.column === index ? 'is-selected' : ''}><button aria-label={`Selecionar coluna ${columnLetter(index)}`} onClick={() => setSelection({ row: null, column: index })}>{columnLetter(index)}</button></th>)}</tr><tr className="wb-data-headers"><th>{view.sheet.headerRow + 1}</th>{view.sheet.headers.map((header, index) => <th key={index} title={header}><button className="wb-header-label" aria-label={`Selecionar cabeçalho ${header}`} onClick={() => setSelection({ row: null, column: index })} onDoubleClick={() => { if (!view.sheet.formulaHeaders?.includes(index)) setStructureDialog({ action: 'renameHeader', workbook: view.workbook, sheet: view.sheet, selection: { row: null, column: index } }); }}>{header}</button></th>)}</tr></thead><tbody>{filteredRows.map(({ row, index }) => <tr key={`${offset}-${index}`} className={selection?.row === offset + index && selection.column === null ? 'is-selected-row' : ''}><th scope="row" className={selection?.row === offset + index ? 'is-selected' : ''}><button tabIndex={-1} aria-label={`Selecionar linha ${view.sheet.headerRow + offset + index + 2}`} onClick={() => setSelection({ row: offset + index, column: null })}>{view.sheet.headerRow + offset + index + 2}</button></th>{row.map((value, column) => { const formula = formulas.has(`${offset + index}:${column}`), active = selection?.row === offset + index && selection?.column === column; return <td key={column} data-wb-row={offset + index} data-wb-column={column} className={`${typeof value === 'number' ? 'wb-number-cell' : ''} ${formula ? 'wb-formula-cell' : ''} ${active ? 'is-selected-cell' : ''}`} title={formula ? 'Fórmula: resultado salvo. Somente leitura.' : `${showValue(value)}${value === null ? '' : '\n'}Duplo clique, Enter ou botão Editar célula`} tabIndex={offset + index === tabRow && column === tabColumn ? 0 : -1} aria-label={`${columnLetter(column)}${view.sheet.headerRow + offset + index + 2}, ${view.sheet.headers[column]}: ${showValue(value) || 'vazio'}${formula ? ', fórmula somente leitura' : ''}`} onClick={() => setSelection({ row: offset + index, column })} onFocus={() => setSelection({ row: offset + index, column })} onDoubleClick={() => editCell(offset + index, column, value)} onPaste={event=>pasteCells(event,offset+index,column)} onKeyDown={(event) => cellKey(event, offset + index, column, value)}>{formula && <span className="wb-formula-mark">ƒ</span>}{showValue(value)}</td>; })}</tr>)}</tbody></table>{!filteredRows.length && <div className="wb-no-rows"><Table2 size={25} /><p>{search ? 'Nenhuma célula corresponde à busca nesta página.' : 'Esta aba está pronta para receber seus dados.'}</p>{!search && !view.workbook.structureLocked && <button className="wb-button" disabled={busy} onClick={() => view.sheet.columnCount ? mutateStructure({ action: 'insertRows', index: 0 }) : openStructure('insertColumns')}><Plus size={16} />{view.sheet.columnCount ? 'Adicionar primeira linha' : 'Adicionar primeira coluna'}</button>}</div>}</div>
            <div className="wb-tabs-row"><div className="wb-sheet-tabs" role="tablist" aria-label="Abas da planilha">{view.workbook.sheets.map((sheet) => <button key={sheet.name} role="tab" aria-selected={sheet.name === view.sheet.name} className={sheet.name === view.sheet.name ? 'is-active' : ''} disabled={busy} onClick={() => chooseSheet(sheet.name)}><Table2 size={14} />{sheet.name}</button>)}</div><button className="wb-new-sheet" disabled={busy || view.workbook.sheets.length >= 30} onClick={() => openStructure('addSheet')}><Plus size={16} /><span>Nova aba</span></button></div>
            <footer className="wb-grid-footer"><span><PencilLine size={13} />Digite para editar · Enter salva · Ctrl+V cola células</span><div><span>{view.sheet.rowCount ? `${number(offset + 1)}–${number(Math.min(offset + PAGE_SIZE, view.sheet.rowCount))}` : '0'} de {number(view.sheet.rowCount)}{search && ` · ${number(filteredRows.length)} na busca`}</span><button className="wb-icon-button" aria-label="Página anterior" disabled={busy || offset === 0} onClick={() => { setOffset(Math.max(0, offset - PAGE_SIZE)); setSelection(null); }}><ChevronLeft size={17} /></button><button className="wb-icon-button" aria-label="Próxima página" disabled={busy || offset + PAGE_SIZE >= view.sheet.rowCount} onClick={() => { setOffset(offset + PAGE_SIZE); setSelection(null); }}><ChevronRight size={17} /></button></div></footer>
          </> : <div className="wb-viewer-loading"><FileSpreadsheet size={28} /><p>{error ? 'Não foi possível abrir a planilha. Atualize para tentar novamente.' : 'Selecione ou crie uma planilha para começar.'}</p>{error && <button className="wb-button" onClick={refreshView}>Tentar novamente</button>}</div>}
        </section>
      </div>
    </>}
    <div className="wb-bottom-links"><a href="/api/workbooks/templates/inventory"><ArrowDownToLine size={14} />Baixar modelo de estoque</a><span>XLSX e CSV · até {uploadLimitMb} MB</span></div>
    {dragging && <div className="wb-drop-overlay"><UploadCloud size={46} /><h3>Solte suas planilhas aqui</h3><p>XLSX ou CSV · até {uploadLimitMb} MB por arquivo</p></div>}
    {creating && <CreateWorkbookDialog onClose={() => setCreating(false)} onCreated={created} />}
    {editing && <CellEditor {...editing} onClose={() => setEditing(null)} onSaved={updated} onRefresh={refreshView} notify={notify} />}
    {structureDialog && <StructureDialog context={structureDialog} onClose={() => setStructureDialog(null)} onSaved={updated} onRefresh={refreshView} notify={notify} />}
    {historyFor && <VersionsDialog workbook={historyFor} onClose={() => setHistoryFor(null)} />}
    {importing && <ImportDialog {...importing} branches={branches} defaultBranchId={defaultBranchId} onClose={() => setImporting(null)} onImported={updated} notify={notify} />}
  </div>;
}

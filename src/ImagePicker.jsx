import { useRef, useState } from 'react';
import { Camera, Loader2, X } from 'lucide-react';
import { api } from './api';

export default function ImagePicker({ value = [], onChange, label = 'Fotos da peça', max = 4 }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function upload(event) {
    const files = [...(event.target.files || [])];
    event.target.value = '';
    if (!files.length) return;
    if (files.length + value.length > max) { setError(`Adicione até ${max} imagens.`); return; }
    setBusy(true); setError('');
    const uploaded = [];
    try {
      for (const file of files) {
        if (file.size > 3 * 1024 * 1024) throw new Error('Cada imagem deve ter até 3 MB.');
        const body = new FormData(); body.append('file', file);
        const result = await api('/api/attachments', { method: 'POST', body });
        uploaded.push(result.id);
      }
    } catch (cause) { setError(cause.message); }
    finally { if (uploaded.length) onChange([...new Set([...value, ...uploaded])]); setBusy(false); }
  }
  return <div className="image-picker full"><span className="field-caption">{label}</span><div className="image-picker-grid">
    {value.map(id => <div className="image-picker-item" key={id}><img src={`/api/attachments/${encodeURIComponent(id)}/content`} alt="Imagem cadastrada da peça"/><button type="button" aria-label="Remover imagem do cadastro" onClick={() => onChange(value.filter(item => item !== id))}><X size={14}/></button></div>)}
    {value.length < max && <button className="image-picker-add" type="button" disabled={busy} onClick={() => input.current?.click()}>{busy ? <Loader2 size={20} className="spin"/> : <Camera size={22}/>}<span>{busy ? 'Enviando…' : 'Adicionar foto'}</span></button>}
  </div><input ref={input} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={upload}/><small>PNG, JPEG ou WebP · até 3 MB por imagem.</small>{error && <p className="form-error" role="alert">{error}</p>}</div>;
}

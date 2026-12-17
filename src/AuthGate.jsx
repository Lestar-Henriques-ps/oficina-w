import { useEffect, useState } from 'react';
import { ArrowRight, LockKeyhole, Loader2, Wrench } from 'lucide-react';
import { api } from './api';

export default function AuthGate({ children }) {
  const [session, setSession] = useState(null);
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const check = () => api('/api/auth/session').then(setSession).catch(cause => setError(cause.message));
  useEffect(() => { check(); const expired = () => { setSession({ required: true, authenticated: false }); setError('Sua sessão terminou. Entre novamente para continuar.'); }; window.addEventListener('oficina-session-expired', expired); return () => window.removeEventListener('oficina-session-expired', expired); }, []);
  async function login(event) {
    event.preventDefault(); setBusy(true); setError('');
    try { await api('/api/auth/login', { method: 'POST', body: { password, ...(email.trim()?{email:email.trim()}:{}) } }); setPassword(''); await check(); }
    catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  if (session && (!session.required || session.authenticated)) return children;
  return <div className="auth-screen"><div className="auth-card"><span className="auth-logo"><Wrench size={28}/></span><h1>Oficina<span>Seu trabalho começa com uma conversa.</span></h1>
    {!session ? <div className="auth-loading">{error ? <><p role="alert">{error}</p><button className="btn primary" onClick={() => { setError(''); check(); }}>Tentar novamente</button></> : <><Loader2 size={21} className="spin"/><p>Abrindo seu espaço de trabalho…</p></>}</div> : <form onSubmit={login}><label className="field"><span>E-mail do usuário</span><input type="email" autoComplete="username" value={email} onChange={event=>setEmail(event.target.value)} placeholder="Deixe em branco para usar a senha da oficina"/></label><label className="field"><span>Senha de acesso</span><input type="password" autoComplete="current-password" autoFocus required value={password} onChange={event => setPassword(event.target.value)} placeholder="Entre com a senha da oficina"/></label>{error && <p className="form-error" role="alert">{error}</p>}<button className="btn primary" disabled={busy}>{busy ? <Loader2 size={18} className="spin"/> : <ArrowRight size={18}/>}Entrar na Oficina</button><p className="auth-footnote"><LockKeyhole size={14}/>Acesso reservado aos responsáveis pela oficina.</p></form>}
  </div></div>;
}

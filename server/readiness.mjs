import {DomainError} from './db.mjs';
export const READINESS_ITEMS=[
 {id:'navigation',group:'Aplicativo',title:'Menu organizado, recolher/expandir no rodapé e Minha Conta',owner:'Oficina',done:true,detail:'Principal, Gestão, Cadastros e Configurações; preferências pessoais persistidas.'},
 {id:'photos',group:'Aplicativo',title:'Fotos no card da OS e no estoque',owner:'Oficina',done:true,detail:'Foto enviada tem prioridade. Referências públicas têm crédito; placa e cor identificam o veículo.'},
 {id:'workbook',group:'Aplicativo',title:'Editor com faixa de opções e abas na base',owner:'Oficina',done:true,detail:'Edição, linhas, colunas, arquivos e versões. Fórmulas importadas usam o resultado salvo.'},
 {id:'agents',group:'Aplicativo',title:'Agentes ligados a estoque, compras, financeiro e planilhas',owner:'Oficina',done:true,detail:'Execução, relatório, agenda e propostas de compras. Regras locais funcionam sem conta de IA.'},
 {id:'commissions',group:'Aplicativo',title:'Critérios condicionais de comissão',owner:'Oficina',done:true,detail:'Por mecânico, serviço, filial, categoria, receita e horas; as OS preservam a regra aplicada.'},
 {id:'ai',group:'Conectar contas',title:'Conectar o provedor de inteligência artificial',owner:'Power Data',detail:'Usar uma conta com acesso à API, escolher modelo e testar a conexão em Conexões. Assinatura de chat não é uma credencial de API.',route:'integrations',account:true,links:[{label:'Ollama (alternativa local)',url:'https://ollama.com/'},{label:'OpenRouter (API compatível)',url:'https://openrouter.ai/'}]},
 {id:'plate',group:'Conectar contas',title:'Ativar a consulta automática de placas',owner:'Power Data',detail:'Conector Placa Fipe disponível. Exige token/saldo. O serviço cidadão SENATRAN exige login, RENAVAM e documento do proprietário.',route:'settings',account:true,links:[{label:'Placa Fipe',url:'https://placafipe.com.br/'},{label:'Documentação do conector',url:'https://doc.placafipe.com.br/api/getplaca.html'},{label:'Consulta oficial SENATRAN',url:'https://www.gov.br/pt-br/servicos/consultar-dados-de-veiculo-na-base-renavam'}]},
 {id:'fiscal-account',group:'Fiscal e bancos',title:'Escolher emissor e criar conta de homologação',owner:'Power Data',detail:'Cadastrar empresa, município/UF e credencial de sandbox. Não usar dados fictícios como cadastro fiscal real.',account:true,links:[{label:'Focus NFe',url:'https://focusnfe.com.br/'}]},
 {id:'fiscal-connector',group:'Fiscal e bancos',title:'Conectar e homologar a emissão fiscal',owner:'Oficina + contador',detail:'Implementar o contrato do emissor escolhido, certificado e regimes. Validar autorização, rejeição, cancelamento e consulta. Hoje há rascunhos e importação manual de XML.'},
 {id:'sefaz',group:'Fiscal e bancos',title:'Homologar consulta e distribuição de NF-e na SEFAZ',owner:'Oficina + contador',detail:'Exige identificação e certificado da empresa. Hoje o XML pode ser carregado e conferido manualmente.'},
 {id:'bank-account',group:'Fiscal e bancos',title:'Criar conta de teste no banco/provedor de cobrança',owner:'Power Data',detail:'Selecionar conta sandbox para boleto/PIX. Dados de teste não movimentam uma conta real.',account:true,links:[{label:'Documentação Asaas',url:'https://docs.asaas.com/'},{label:'Documentação Efí',url:'https://dev.efipay.com.br/'}]},
 {id:'bank-connector',group:'Fiscal e bancos',title:'Conectar cobrança e conciliação automática',owner:'Oficina',detail:'Integrar credenciais e webhooks assinados após definir provedor. Hoje existem títulos e liquidações internas.'},
 {id:'tef',group:'Fiscal e bancos',title:'Homologar TEF e terminal de pagamento',owner:'Power Data + adquirente',detail:'Selecionar adquirente/terminal e integrar o protocolo homologado. O PDV interno está disponível.'},
 {id:'sintegra',group:'Fiscal e bancos',title:'Implementar e validar arquivo Sintegra',owner:'Oficina + contador',detail:'Definir obrigações aplicáveis e validar o arquivo com o responsável fiscal.'},
 {id:'worker',group:'Infraestrutura',title:'Manter agentes agendados sem navegador aberto na nuvem',owner:'Power Data',detail:'Docker executa a agenda com o servidor ligado. Na prévia Vercel a agenda é processada enquanto a aplicação está aberta; falta um worker/agendador permanente.'},
 {id:'storage',group:'Infraestrutura',title:'Armazenamento e recuperação de produção',owner:'Power Data',detail:'Definir banco, armazenamento de anexos, retenção e ensaio de restauração. Prévia: 3 MB por arquivo e 64 MB por espaço.'},
 {id:'tenants',group:'Infraestrutura',title:'Isolar empresas independentes e configurar domínio',owner:'Power Data',detail:'Filiais estão no mesmo espaço. Empresas independentes exigem isolamento de dados e permissões por tenant.'},
 {id:'store-payment',group:'Conectar contas',title:'Ativar loja e pagamento on-line, se necessário',owner:'Power Data',detail:'Catálogo, reserva, pedido e entrega disponíveis. Gateway depende de conta, integração e validação de webhooks.',route:'storefront',account:true},
 {id:'migration',group:'Validação final',title:'Importar dados reais e conferir saldos iniciais',owner:'Oficina + usuário',detail:'Exportar do sistema anterior, importar planilhas e conferir clientes, estoque, financeiro e ordens.'},
 {id:'acceptance',group:'Validação final',title:'Executar um atendimento completo com o usuário',owner:'William + Power Data',detail:'Voz, OS, peça faltante, fornecedor, recebimento, execução, comissão, cobrança e entrega; usar homologação para serviços externos.'}
];
const markdownEscape=value=>String(value||'').replace(/[\r\n]+/g,' ').replace(/\[/g,'(').replace(/\]/g,')');
export function readinessState(store){
 const saved=store.getSetting('readinessChecklist')||{},ai=store.getSetting('assistantConfig')?.ai||{},plate=store.getSetting('vehicleProvider')||{};
 return READINESS_ITEMS.map(item=>({...item,status:saved[item.id]?.status||(item.done?'done':'pending'),notes:saved[item.id]?.notes||'',updatedAt:saved[item.id]?.updatedAt||null,updatedBy:saved[item.id]?.updatedBy||'',verifiedConnection:item.id==='plate'?plate.enabled===true:item.id==='ai'?ai.lastTestOk===true&&ai.provider!=='local'&&Date.now()-Date.parse(ai.lastTestAt||'')<15*60*1000:null}));
}
export function readinessMarkdown(items){
 let output='# Checklist de implantação — Oficina\n\nAtualizado em '+new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short',timeZone:'America/Sao_Paulo'}).format(new Date())+' (Brasília).\n\nMarcação da equipe não substitui o teste de uma conexão. Nunca registre senhas ou tokens neste documento.\n\n';
 let group='';for(const item of items){if(group!==item.group){group=item.group;output+='## '+group+'\n\n';}output+='- ['+(item.status==='done'?'x':' ')+'] **'+item.title+'** — '+item.owner+'\n  - Situação: '+({pending:'Pendente',progress:'Em andamento',blocked:'Bloqueado',done:'Concluído'}[item.status])+'\n  - '+item.detail+'\n';if(item.notes)output+='  - Observações: '+markdownEscape(item.notes)+'\n';for(const link of item.links||[])output+='  - ['+link.label+']('+link.url+')\n';output+='\n';}return output;
}
export function registerReadinessRoutes(app,store){
 const guard=(req)=>{if(!['admin','manager'].includes(req.oficinaIdentity?.role))throw new DomainError('Checklist reservado a administradores e gestores.',403);};
 app.get('/api/readiness',(req,res)=>{guard(req);res.json({items:readinessState(store)});});
 app.patch('/api/readiness/:id',(req,res)=>{
  guard(req);if(!READINESS_ITEMS.some(item=>item.id===req.params.id))throw new DomainError('Etapa não encontrada.',404);
  if(!req.body||!['pending','progress','blocked','done'].includes(req.body.status)||typeof (req.body.notes??'')!=='string'||(req.body.notes||'').length>2000)throw new DomainError('Informe situação e observações válidas.');
  if(/\bsk-[A-Za-z0-9_-]{12,}/.test(req.body.notes||''))throw new DomainError('Use o campo protegido da conexão para guardar credenciais.');
  const values=store.getSetting('readinessChecklist')||{};values[req.params.id]={status:req.body.status,notes:(req.body.notes||'').trim(),updatedAt:new Date().toISOString(),updatedBy:req.oficinaIdentity.name};store.setSetting('readinessChecklist',values);res.json({items:readinessState(store)});
 });
 app.get('/api/readiness/document',(req,res)=>{guard(req);res.type('text/markdown; charset=utf-8').attachment('Checklist-Oficina.md').send(readinessMarkdown(readinessState(store)));});
 return {state:req=>({readiness:['admin','manager'].includes(req.oficinaIdentity?.role)?readinessState(store):[]})};
}

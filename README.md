# Oficina

Central de operação para oficinas, com **conversa por voz, texto e imagens** como tela principal. Reúne atendimento, OS em PDF, estoque por filial, compras, financeiro, PDV, comissões, pista, checklists, produtividade, clientes e planilhas editáveis.

## Experiência e agentes — 0.4.0

O botão de recolher **e** expandir fica no rodapé da barra lateral. Principal permanece aberto; Gestão, Cadastros e Configurações podem ser recolhidos separadamente. Na barra reduzida, as seções têm acesso por painel flutuante. **Minha Conta** fica no canto superior direito, com perfil, aparência, página inicial, filial, densidade, voz, imagens e acesso às regras da oficina.

- OS: foto à direita, identificação e serviços à esquerda, placa/cor em destaque e data/valor no rodapé.
- Estoque: fotos, lista/cards, filtros próprios com teclado, ordenação e saldos por filial.
- Planilhas: faixa Página Inicial / Inserir / Dados / Arquivo, barra de valores, edição com Enter, colagem tabulada de até 5.000 células, versões e abas na base. O download **Baixar XLSX** contém a versão atual; **Arquivo original** preserva a entrada.
- Comissões: critérios por mecânico, serviço, filial, categoria, receita líquida da linha e horas. Maior prioridade vence; critérios não se acumulam e OS existentes preservam a regra aplicada.
- Fornecedores: documento opcional com dígitos verificadores, CPF/CNPJ numérico e CNPJ alfanumérico, telefone com DDD e contato. A validação de formato não comprova situação cadastral.
- [Checklist de implantação](docs/Checklist-Oficina.md): disponível também em Configurações, com situação, responsável, observações, links para contas e download atualizado.

### Agentes

Cinco especialidades iniciais: **Reposição de estoque**, **Financeiro e caixa**, **Acompanhamento de serviços**, **Comissões da equipe** e **Conferência de planilhas**. Cada agente tem escopo, instruções, opção de IA, agenda e histórico. Os agentes usam os registros reais; suas análises locais funcionam sem chave de IA.

O agente de reposição considera disponível, reservas, demanda de OS e compras pendentes; compara até três fornecedores com cotações cadastradas e prepara propostas. Os pedidos são criados após confirmar no chat. Mudanças nos dados invalidam a análise usada para preparar compras. Nenhuma mensagem, compra externa, pagamento ou emissão fiscal ocorre automaticamente.

A interpretação opcional usa a IA configurada na própria Oficina. O modo de análise restringe ferramentas de gravação também no servidor. A conferência de planilha cobre as primeiras 200 linhas da aba; a IA recebe uma amostra de até 60 linhas. Limites aparecem no relatório.

Agenda: execução manual, a cada hora ou diária. **Docker:** o processo verifica a agenda a cada 30 segundos enquanto está ligado. **Prévia Vercel:** o navegador verifica a agenda a cada minuto enquanto o aplicativo está aberto. Execução permanente na nuvem depende do worker listado no checklist. Credenciais e assinaturas de chats externos não são criadas nem conectadas automaticamente.

Comandos locais adicionais:

```text
agentes
executar agente Reposição de estoque
executar agente Financeiro e caixa
planilhas
```

Em **Conexões**, os atalhos OpenRouter e Ollama preenchem o tipo/endereço do provedor. Informe o modelo, a credencial quando necessária e teste a conexão. Não é necessário Codex para operar a aplicação.

## Operação integrada

A identidade visual existente foi preservada. O menu começa nas seções e mantém os controles de recolher e expandir no mesmo rodapé. As configurações usam a largura disponível e a biblioteca de planilhas fica recolhida por padrão.

| Área | Fluxo disponível |
| --- | --- |
| Compras | Pedidos, recebimentos parciais, rateio de custos e contas a pagar somente do que chegou |
| Financeiro | Contas, categorias, parcelas, liquidações parciais, saldo e conciliação dos registros anteriores |
| Caixa / PDV | Abertura, suprimento, sangria, venda com pagamentos divididos, fechamento e diferenças |
| Filiais | Saldos e reservas por unidade, transferências sem consumir reservas de outra operação |
| Relatórios | DRE gerencial por competência, DRD/fluxo realizado, margem, ticket e filtros de período/filial |
| Pista | Boxes, prioridade, prazos e etapa operacional |
| Checklists | Modelos, campos obrigatórios, fotos e bloqueio de conclusão conforme as regras |
| Produtividade | Cronômetros, pausas, custo/hora e comparação com tempo previsto por serviço |
| OS | Fotos, vídeos, PDF, campos próprios e assinatura eletrônica simples com documento preservado |
| Catálogo | Produtos similares, tempos de serviço e etiquetas em PDF com dimensões configuráveis |
| Loja | Catálogo público opcional em `/loja`, pedidos, reservas e entrega ligada à venda e ao contas a receber |
| Acessos | Usuários sem limite fixo, perfis e chaves individuais revogáveis para `/api/v1` |
| Backups | Exportação completa e histórico diário automático em nuvem, com retenção de 7 dias |

A loja começa desativada. Sua entrega gera venda e conta a receber na mesma transação da baixa de estoque; não presume pagamento. OS concluídas podem gerar parcelas no financeiro. Receitas de OS e vendas não são somadas novamente quando os títulos são liquidados. Registros financeiros antigos permanecem identificados até sua conciliação, sem cópia automática que duplicaria valores.

O assistente consulta os novos módulos e pode propor movimentação na pista, aplicação de checklist, pedido de compra e título financeiro. Essas novas gravações sempre exigem confirmação, inclusive quando atendimentos automáticos estiverem habilitados. Configurações, saldo e regras são conferidos novamente antes da execução.

## Executar no Windows com Docker

Na pasta `E:\PESSOAL\oficina-w`, abra **Iniciar-Oficina.cmd** com o Docker Desktop em execução. O inicializador gera a versão atual e abre **http://127.0.0.1:4319**.

```powershell
docker compose --project-name willian up --detach --build --wait --wait-timeout 120
```

O identificador interno do Compose continua `willian` para atualizar a instalação existente sem criar outro serviço na mesma porta. A marca e a aplicação são **Oficina**. Os inicializadores antigos continuam redirecionando para o novo.

Os registros, arquivos e credenciais ficam na pasta `data`, montada em `/app/data`. A reconstrução da imagem preserva essa pasta. A porta é publicada somente em `127.0.0.1`. Nenhum outro projeto Docker é alterado pelo inicializador. Para usar outra porta, configure `DOCKER_PORT` antes de executar o inicializador.

## Atendimento pela conversa

1. Cadastre os mecânicos em **Equipe e comissões**, incluindo as regras individuais quando necessário.
2. Importe o estoque em **Planilhas** ou cadastre as peças em **Estoque**. Fotos são opcionais.
3. Cadastre serviços, fornecedores e ofertas para reutilizar preços, horas e informações de reposição.
4. Descreva o atendimento no chat. A IA pode consultar os registros, identificar os cadastros e criar uma OS completa.
5. Confira o cartão com receita, custo das peças, comissões e contribuição estimada da oficina. Baixe o PDF da OS.
6. Se faltarem peças, compare até três ofertas e prepare o pedido ao fornecedor. Registre a chegada das peças e conclua a OS para efetivar a baixa do estoque.

O modo **automático** cria o atendimento quando recebe uma instrução explícita e completa. O modo **confirmar** apresenta uma proposta única antes da criação. Dúvidas, cadastros ambíguos ou dados ausentes exigem esclarecimento. Solicitações negadas ou de simulação não são executadas automaticamente. Alterações como conclusão de OS continuam com confirmação e histórico.

### Demonstração sem chave de IA

O modo local é um interpretador de comandos estruturados, identificado na interface. Ele não substitui um modelo de linguagem e não reconhece imagens.

```text
Criar OS para cliente João Silva; placa ABC1D23; veículo Fiat Uno; mecânico Carlos; serviço Troca de óleo 1 x 120; peça OLEO5W30 4 x 45; 2 horas
Receber estoque OLEO5W30; quantidade 4; custo 20
Atribuir mecânico Carlos à OS OS-0001
Solicitar peça OLEO5W30; fornecedor Auto Peças; quantidade 2; OS 0001
PDF da OS 0001
Concluir OS 0001
```

O mecânico e o fornecedor precisam existir. O trecho do mecânico pode ser omitido. Uma peça ainda não cadastrada é criada com saldo zero e custo pendente; não se inventa disponibilidade. Informe as horas por serviço quando houver mais de um serviço com remuneração por hora.

### Voz e imagens

O microfone usa o reconhecimento de fala do navegador em português do Brasil. O usuário pode revisar o texto ou habilitar **Enviar ao terminar de falar**. Há leitura de respostas em voz alta. Chrome/Edge, permissão de microfone e acesso ao serviço de reconhecimento são necessários; o texto permanece disponível quando a voz não estiver disponível.

O chat aceita até três imagens PNG/JPEG/WebP por mensagem, de até 3 MB cada. O servidor valida o conteúdo. Modelos com visão podem usar as imagens para ajudar na identificação; códigos e aplicação da peça devem ser conferidos. O estoque também aceita fotos persistidas por item.

## Conectar a inteligência artificial

Em **Integrações → Inteligência artificial**, selecione OpenAI, Ollama ou API compatível, informe o modelo e use **Salvar e testar conexão**. A OpenAI usa a Responses API, ferramentas estruturadas, visão e pesquisa web opcional. O modelo sugerido é configurável.

Chaves ficam exclusivamente no servidor, cifradas quando salvas pelo aplicativo. Não coloque credenciais no código, no Git ou em variáveis `VITE_*`. Também são aceitas `OPENAI_API_KEY`, `OPENAI_MODEL` e `OFICINA_ENCRYPTION_KEY` no ambiente do servidor. Os dados relevantes e as imagens anexadas são enviados ao provedor escolhido quando a IA é usada.

A pesquisa web de fornecedores precisa ser ativada nas configurações. Ela devolve fontes e referências; não grava preços encontrados como cotações confirmadas nem garante estoque ou compatibilidade. A comparação financeira usa as ofertas cadastradas.

Ollama utiliza um serviço e modelo já instalados. No Docker Desktop, o endereço padrão do Ollama no Windows é `http://host.docker.internal:11434`; sem Docker, `http://127.0.0.1:11434`. O modelo precisa oferecer ferramentas e, para imagens, visão.

## Regras financeiras e estoque

- Comissão por **produto**, **percentual do serviço**, **hora**, ou percentual + hora. Regras gerais podem ser substituídas por mecânico e por serviço.
- Descontos são rateados em centavos. A OS preserva a regra de comissão utilizada; mudanças futuras não reescrevem seus valores.
- O cartão mostra **contribuição estimada**: receita menos custo das peças e comissões. Não é lucro líquido; impostos e despesas gerais não foram deduzidos.
- Comissões de ordens abertas são previstas; nas concluídas, aparecem como a pagar. Nenhuma transferência financeira é realizada.
- A OS reserva as peças vinculadas. A disponibilidade considera outras reservas; a baixa física só ocorre na conclusão e não pode acontecer duas vezes.
- Recebimentos somam ao saldo. A edição manual/importação do saldo substitui a quantidade após validação. Custos anteriormente desconhecidos podem ser preenchidos nas ordens abertas; ordens concluídas ficam preservadas.
- O PDF do cliente não mostra margem/custo/comissão. O relatório interno inclui os valores gerenciais.

## Planilhas

Criação em branco ou por modelo, edição de células, linhas, colunas, cabeçalhos e abas, importação e exportação de XLSX/CSV, com original preservado e histórico das últimas 20 versões. Edição concorrente exige atualização da versão, evitando sobrescrever o trabalho de outra sessão. Permite importar estoque, clientes e registros financeiros após uma prévia validada. O mesmo conteúdo não duplica registros nem restaura saldos consumidos. Fórmulas usam o valor calculado salvo no Excel; o aplicativo não recalcula fórmulas. Recalcule no Excel antes de reimportar uma planilha alterada que contenha fórmulas. Operações estruturais que poderiam deslocar referências de fórmulas são bloqueadas quando não há um motor de cálculo; células comuns e novas abas continuam editáveis.

Limites: 20 MB por arquivo no Docker; 3 MB na V1 da Vercel; até 30 abas, 20 mil linhas e 100 colunas por aba. Arquivos `.xls`, macros ou vínculos externos precisam ser convertidos para uma cópia simples `.xlsx`.

## Veículos e imagens

O cadastro aceita cor, combustível e fotos reais. A consulta por placa usa o contrato documentado da Placa Fipe e precisa de token e saldo do provedor, configurados na própria Oficina. Não consulta dados do proprietário. Sem credencial, o cadastro manual e os veículos já cadastrados continuam disponíveis.

Imagens públicas do modelo podem ser consultadas no Wikimedia Commons, com atribuição e licença, quando há correspondência adequada. São identificadas como ilustrativas: versão e cor podem diferir. A foto enviada pelo usuário tem prioridade. A consulta externa envia somente marca/modelo, nunca placa ou dados do cliente.

## Syscar, fornecedores e emissão fiscal

O Syscar anuncia integração por API, mas a implementação depende do contrato técnico, endpoints e acesso da conta. Salvar uma URL/token não ativa sincronização. A tela inclui um texto para solicitar a documentação ao fornecedor; nenhuma mensagem é enviada pelo aplicativo.

Os pedidos de peças são rascunhos com produto, quantidade, veículo e referência da OS quando informados. O link abre o WhatsApp para revisão e envio pelo usuário. Não existe disparo externo automático nesta V1.

A Central fiscal permite rascunhos de NF-e, NFS-e, NFC-e, CF-e e documento conjugado, cadastro de dados tributários e importação manual de XML de NF-e com prévia, conferência do destinatário e confirmação de estoque/financeiro. A validação local do XML não substitui a consulta da situação ou da assinatura na SEFAZ.

A preparação fiscal automática é opcional: ao concluir uma OS com serviços, gera o **rascunho**. Não transmite nem emite NFS-e. Uma integração fiscal real exige emissor, credenciais/certificado e homologação; a Oficina não presume esses contratos. Consulta direta à SEFAZ, emissão oficial, boletos bancários, TEF e Sintegra continuam dependentes de provedor, credenciais, certificado, regras fiscais e homologação. Não há emissão, cobrança ou envio automático externo simulado como sucesso.

## Vercel

A aplicação está preparada para frontend estático e API Node.js 24 na Vercel. **Não publique apenas com SQLite em `/tmp`**: o modo cloud exige PostgreSQL, senha da oficina, segredo de sessão e chave estável de criptografia. A prévia é publicada em https://oficina-w.vercel.app, vinculada à branch `main`.

Leia [docs/Vercel.md](docs/Vercel.md) e configure as variáveis descritas em `.env.example` no ambiente da Vercel. A V1 usa um espaço privado para uma oficina e persistência transacional de snapshot, com limite de 64 MB. A resposta de sucesso só sai após o commit; erros desfazem a requisição. A autenticação usa cookie HttpOnly e sessão assinada. Há usuários com permissões individuais e filiais dentro do mesmo espaço. Empresas independentes com isolamento de banco/tenant, armazenamento de grande volume e escalabilidade de produção dependem da infraestrutura futura da Power Data. O histórico automático guarda a primeira cópia anterior a uma alteração por dia, durante 7 dias; dias sem mudança não criam cópias.

## Desenvolvimento e verificação

```sh
npm ci
npm run dev
npm run build
npm test
```

Os testes automatizados usam bases temporárias e não alteram `data`. Há cobertura para transações, reserva/baixa, comissões, PDFs, planilhas, propostas, visão, credenciais, autenticação e persistência em instâncias novas. O teste real PostgreSQL usa `OFICINA_TEST_DATABASE_URL` e uma linha temporária de workspace. Os testes visuais em `tests/ui-smoke.mjs` e `tests/conversation-ui.mjs` precisam de Playwright e Chromium disponíveis e geram evidências em `artifacts/qa`.

O Docker usa Node sem privilégios de administrador. Dependências transitivas do ExcelJS têm overrides específicos para versões corrigidas, validados por testes de leitura, escrita e importação de XLSX.

## Acessos e API

Administrador e gestor utilizam o assistente operacional. Operação, Financeiro e Consulta têm limites específicos aplicados também no servidor. A senha geral da nuvem continua sendo o acesso do responsável. Localmente, o primeiro usuário deve ser um administrador ativo; depois disso a instalação passa a exigir login.

Chaves em **API de integração** são exibidas apenas na criação e podem ser revogadas. Use `Authorization: Bearer <chave>` e a origem pública exata. Todas as criações em `/api/v1` exigem `Idempotency-Key`; a repetição com o mesmo conteúdo não duplica o registro. O esquema e os exemplos estão na tela da API.

## Backup local

A seção **Backups** permite baixar um arquivo `.oficina.gz` com SQLite, planilhas, anexos e as chaves locais necessárias à recuperação das credenciais. O arquivo deve ficar em local protegido. Como alternativa, pare somente este projeto antes de copiar a pasta `data` inteira:

```powershell
docker compose --project-name willian stop app
```

Inclua os arquivos de proteção das credenciais. Reinicie pelo inicializador depois do backup. Não copie um SQLite aberto sem coordenar o checkpoint e não publique dados/segredos: `data`, `.env`, `artifacts`, `node_modules` e `dist` estão excluídos do Git.

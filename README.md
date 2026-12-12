# Oficina

Central de operação para oficinas, com **conversa por voz, texto e imagens** como tela principal. Reúne atendimento, OS em PDF, estoque, comissões, fornecedores, clientes e planilhas.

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

Importação, visualização por abas, mapeamento e edição de XLSX/CSV, com original preservado. Permite importar estoque, clientes e registros financeiros após uma prévia validada. O mesmo conteúdo não duplica registros nem restaura saldos consumidos. Fórmulas usam o valor calculado salvo no Excel; o aplicativo não recalcula fórmulas. Recalcule no Excel antes de reimportar uma planilha alterada que contenha fórmulas.

Limites: 20 MB por arquivo no Docker; 3 MB na V1 da Vercel; até 30 abas, 20 mil linhas e 100 colunas por aba. Arquivos `.xls`, macros ou vínculos externos precisam ser convertidos para uma cópia simples `.xlsx`.

## Syscar, fornecedores e emissão fiscal

O Syscar anuncia integração por API, mas a implementação depende do contrato técnico, endpoints e acesso da conta. Salvar uma URL/token não ativa sincronização. A tela inclui um texto para solicitar a documentação ao fornecedor; nenhuma mensagem é enviada pelo aplicativo.

Os pedidos de peças são rascunhos com produto, quantidade, veículo e referência da OS quando informados. O link abre o WhatsApp para revisão e envio pelo usuário. Não existe disparo externo automático nesta V1.

A preparação fiscal automática é opcional: ao concluir uma OS com serviços, gera o **rascunho**. Não transmite nem emite NFS-e. Uma integração fiscal real exige emissor, credenciais/certificado e homologação; a V1 não presume esses contratos.

## Vercel

A aplicação está preparada para frontend estático e API Node.js 24 na Vercel. **Não publique apenas com SQLite em `/tmp`**: o modo cloud exige PostgreSQL, senha da oficina, segredo de sessão e chave estável de criptografia. O repositório e o projeto serão vinculados quando fornecidos pelo responsável.

Leia [docs/Vercel.md](docs/Vercel.md) e configure as variáveis descritas em `.env.example` no ambiente da Vercel. A V1 usa um espaço privado para uma oficina e persistência transacional de snapshot, com limite de 64 MB. A resposta de sucesso só sai após o commit; erros desfazem a requisição. A autenticação usa cookie HttpOnly e sessão assinada. Não é uma arquitetura de múltiplas empresas/usuários com permissões individuais.

## Desenvolvimento e verificação

```sh
npm ci
npm run dev
npm run build
npm test
```

Os testes automatizados usam bases temporárias e não alteram `data`. Há cobertura para transações, reserva/baixa, comissões, PDFs, planilhas, propostas, visão, credenciais, autenticação e persistência em instâncias novas. O teste real PostgreSQL usa `OFICINA_TEST_DATABASE_URL` e uma linha temporária de workspace. Os testes visuais em `tests/ui-smoke.mjs` e `tests/conversation-ui.mjs` precisam de Playwright e Chromium disponíveis e geram evidências em `artifacts/qa`.

O Docker usa Node sem privilégios de administrador. Dependências transitivas do ExcelJS têm overrides específicos para versões corrigidas, validados por testes de leitura, escrita e importação de XLSX.

## Backup local

Pare somente este projeto antes de copiar a pasta `data` inteira:

```powershell
docker compose --project-name willian stop app
```

Inclua os arquivos de proteção das credenciais. Reinicie pelo inicializador depois do backup. Não copie um SQLite aberto sem coordenar o checkpoint e não publique dados/segredos: `data`, `.env`, `artifacts`, `node_modules` e `dist` estão excluídos do Git.

# Oficina · V1 na Vercel

O projeto inclui a interface Vite e uma função Node.js em `api/index.mjs`. O Docker continua usando o banco SQLite e os arquivos de `data/` na máquina local. Na Vercel, os dados são persistidos em PostgreSQL; o diretório temporário da função serve somente para executar uma requisição.

## Configuração para a primeira publicação

1. Importe o repositório no projeto correto da Vercel. A configuração `vercel.json` define o build `npm run build`, a saída `dist` e as rotas da API. Use Node.js **24.x**.
2. Conecte um PostgreSQL persistente. A aplicação usa `pg`, com três conexões por instância. A URL deve permitir transações e bloqueio de linha; use a conexão recomendada pelo provedor para aplicações serverless. Mantenha TLS habilitado na URL do provedor.
3. Preencha as variáveis abaixo no painel de variáveis de ambiente da Vercel. Nunca grave seus valores no repositório.
4. Faça primeiro uma publicação de prévia e valide entrada, cadastro, recarregamento dos dados, upload de planilha/imagem e PDF. Esta configuração não publica o projeto automaticamente.

| Variável | Finalidade |
| --- | --- |
| `DATABASE_URL` | Conexão PostgreSQL persistente. |
| `OFICINA_APP_PASSWORD` | Senha de acesso à oficina, com pelo menos 12 caracteres. |
| `OFICINA_SESSION_SECRET` | Segredo aleatório com pelo menos 32 caracteres para assinar as sessões. |
| `OFICINA_ENCRYPTION_KEY` | Chave estável de 32 bytes, representada por 64 caracteres hexadecimais, para proteger credenciais de integrações. |
| `OFICINA_PUBLIC_ORIGIN` | Endereço completo e exato da aplicação, por exemplo `https://oficina.exemplo.com.br`, sem caminho. O endereço específico de publicação `VERCEL_URL` também é aceito. |
| `OFICINA_WORKSPACE_ID` | Identificador do espaço, por exemplo `oficina-v1`. Use outro identificador e, de preferência, outro banco para prévias de desenvolvimento. |
| `OPENAI_API_KEY` | Opcional: credencial da IA configurada no servidor. A chave também pode ser salva pela interface, protegida pela chave de criptografia. |
| `OPENAI_MODEL` | Opcional: modelo da conta escolhido para interpretar atendimentos. |

Para gerar dois segredos e a chave de criptografia, execute localmente `node -e "const c=require('node:crypto'); console.log(c.randomBytes(32).toString('base64url')); console.log(c.randomBytes(32).toString('base64url')); console.log(c.randomBytes(32).toString('hex'))"` e copie os resultados diretamente para os campos protegidos da Vercel. Guarde esses valores em um gerenciador de senhas. A senha de acesso pode ser escolhida separadamente. **Não troque `OFICINA_ENCRYPTION_KEY` sem um procedimento de rotação:** as credenciais já salvas dependem dela.

Sem as variáveis obrigatórias, a API informa o que falta e permanece bloqueada. Ela não cria uma sessão pública nem usa armazenamento temporário como alternativa silenciosa.

## Como a persistência funciona nesta V1

Cada requisição autenticada adquire uma transação e bloqueia a linha do espaço em `oficina_workspaces`. Ela recupera a cópia persistida, valida o manifesto e os hashes dos arquivos, abre um diretório temporário isolado e executa o mesmo domínio usado no Docker.

Ao terminar, a função fecha o SQLite, inclui a base e os arquivos originais de planilhas e imagens em uma cópia compactada, salva essa cópia em PostgreSQL e confirma a transação. **A resposta de sucesso só é entregue depois do commit.** Uma resposta HTTP de erro ou falha de persistência descarta as alterações daquela requisição. O diretório temporário é removido ao final.

O bloqueio de linha impede que duas instâncias sobrescrevam alterações uma da outra. O identificador do espaço separa as bases. Credenciais da IA são criptografadas antes de entrar no banco. A cópia inclui somente `app.sqlite`, `workbooks/` e `attachments/`; não inclui arquivos de código nem chaves locais do Docker.

Esta é uma arquitetura de compatibilidade para demonstrar e operar **uma oficina, com baixa concorrência**, mantendo o domínio validado no ambiente local. Não é o armazenamento final indicado para uma plataforma com várias oficinas e muitos atendentes. O próximo passo de escala é um repositório relacional direto para as entidades e um armazenamento de objetos para arquivos, preservando os contratos dos serviços.

## Limites explícitos

| Item | Limite nesta V1 |
| --- | --- |
| Dados do espaço | 64 MB, somando SQLite e arquivos originais. A operação é rejeitada antes do commit quando ultrapassa o limite. |
| Arquivos persistidos | Até 1.500 arquivos no espaço. |
| Upload na nuvem | Arquivos de até 3 MB; o limite reserva margem para o formulário multipart da função. |
| Imagens | PNG, JPEG ou WebP estático; até 3 MB, 8.192 pixels por lado e 20 megapixels. |
| Imagens por mensagem | Até três. |
| Resposta individual da API | Até 4 MB; divida exportações maiores. |
| Sessão | 12 horas, cookie `HttpOnly`, `Secure` e `SameSite=Strict`. |
| Tentativas de senha | Oito por janela de 15 minutos por origem de rede; a nona é bloqueada. |
| Execução de uma requisição | Até 90 segundos no aplicativo; função configurada com 120 segundos. |

O limite padrão de carga das Vercel Functions é 4,5 MB. A V1 mantém margem abaixo desse valor sem depender da opção beta de cargas maiores. Planilhas que cabem no Docker, mas excedem 3 MB, precisam ser divididas para esta prévia. Imagens podem ser reduzidas antes do envio.

A autenticação protege um espaço de oficina e suas filiais. A versão 0.3 inclui contas individuais com perfis Administrador, Gestor, Operação, Financeiro e Consulta; a senha geral continua como acesso do responsável na nuvem. As restrições são aplicadas no servidor. A recuperação de senha de um funcionário é realizada pelo administrador. Recuperação por e-mail, MFA e empresas independentes com isolamento por tenant continuam pendentes de evolução própria.

## Verificação local do adaptador de nuvem

Os testes comuns rodam com `npm test`. Eles verificam sessão, origem, persistência entre instâncias, concorrência, rollback, imagens privadas e resposta enviada somente após commit.

Há também um teste de integração real com PostgreSQL. A variável `OFICINA_TEST_DATABASE_URL` deve apontar para **um banco de testes**. Execute:

```text
node --test tests/cloud-runtime.test.mjs
```

Quando a variável está presente, o teste abre conexões concorrentes, cria um espaço de teste com identificador aleatório, verifica os valores persistidos e remove esse espaço. Sem a variável, somente esse teste de PostgreSQL é marcado como não executado; os demais continuam rodando.

## Dados, backups e integrações

O banco local do Docker não é enviado automaticamente para a Vercel. A primeira publicação começa em um espaço próprio; a migração de dados reais deve ser planejada quando o ambiente remoto estiver configurado. A aplicação preserva automaticamente a primeira versão anterior a uma alteração de cada dia, com retenção de 7 dias na tabela oficina_workspace_backups. A seção Backups oferece histórico e exportação completa. Dias sem alteração não geram novas cópias. Para produção definitiva, configure também a política independente de backup/recuperação e o armazenamento de anexos da Power Data.

Publicar a interface não ativa automaticamente Syscar, o emissor fiscal ou o envio de mensagens para fornecedores. Essas conexões continuam dependendo das configurações e dos contratos dos respectivos serviços. O status da aplicação identifica o que está conectado e o que ainda é preparação local.

## Referências técnicas

- [Versões de Node.js na Vercel](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
- [Limites de Vercel Functions](https://vercel.com/docs/functions/limitations)
- [Runtimes e armazenamento temporário](https://vercel.com/docs/functions/runtimes)
- [Pool de conexões com Vercel Functions](https://vercel.com/kb/guide/connection-pooling-with-functions)
- [Transações no node-postgres](https://node-postgres.com/features/transactions)

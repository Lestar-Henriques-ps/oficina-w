# Checklist de implantação — Oficina

Atualizado em 17/12/2026, 20:50 (Brasília).

Marcação da equipe não substitui o teste de uma conexão. Nunca registre senhas ou tokens neste documento.

## Aplicativo

- [x] **Menu organizado, recolher/expandir no rodapé e Minha Conta** — Oficina
  - Situação: Concluído
  - Principal, Gestão, Cadastros e Configurações; preferências pessoais persistidas.

- [x] **Fotos no card da OS e no estoque** — Oficina
  - Situação: Concluído
  - Foto enviada tem prioridade. Referências públicas têm crédito; placa e cor identificam o veículo.

- [x] **Editor com faixa de opções e abas na base** — Oficina
  - Situação: Concluído
  - Edição, linhas, colunas, arquivos e versões. Fórmulas importadas usam o resultado salvo.

- [x] **Agentes ligados a estoque, compras, financeiro e planilhas** — Oficina
  - Situação: Concluído
  - Execução, relatório, agenda e propostas de compras. Regras locais funcionam sem conta de IA.

- [x] **Critérios condicionais de comissão** — Oficina
  - Situação: Concluído
  - Por mecânico, serviço, filial, categoria, receita e horas; as OS preservam a regra aplicada.

## Conectar contas

- [ ] **Conectar o provedor de inteligência artificial** — Power Data
  - Situação: Pendente
  - Usar uma conta com acesso à API, escolher modelo e testar a conexão em Conexões. Assinatura de chat não é uma credencial de API.
  - [Ollama (alternativa local)](https://ollama.com/)
  - [OpenRouter (API compatível)](https://openrouter.ai/)

- [ ] **Ativar a consulta automática de placas** — Power Data
  - Situação: Pendente
  - Conector Placa Fipe disponível. Exige token/saldo. O serviço cidadão SENATRAN exige login, RENAVAM e documento do proprietário.
  - [Placa Fipe](https://placafipe.com.br/)
  - [Documentação do conector](https://doc.placafipe.com.br/api/getplaca.html)
  - [Consulta oficial SENATRAN](https://www.gov.br/pt-br/servicos/consultar-dados-de-veiculo-na-base-renavam)

## Fiscal e bancos

- [ ] **Escolher emissor e criar conta de homologação** — Power Data
  - Situação: Pendente
  - Cadastrar empresa, município/UF e credencial de sandbox. Não usar dados fictícios como cadastro fiscal real.
  - [Focus NFe](https://focusnfe.com.br/)

- [ ] **Conectar e homologar a emissão fiscal** — Oficina + contador
  - Situação: Pendente
  - Implementar o contrato do emissor escolhido, certificado e regimes. Validar autorização, rejeição, cancelamento e consulta. Hoje há rascunhos e importação manual de XML.

- [ ] **Homologar consulta e distribuição de NF-e na SEFAZ** — Oficina + contador
  - Situação: Pendente
  - Exige identificação e certificado da empresa. Hoje o XML pode ser carregado e conferido manualmente.

- [ ] **Criar conta de teste no banco/provedor de cobrança** — Power Data
  - Situação: Pendente
  - Selecionar conta sandbox para boleto/PIX. Dados de teste não movimentam uma conta real.
  - [Documentação Asaas](https://docs.asaas.com/)
  - [Documentação Efí](https://dev.efipay.com.br/)

- [ ] **Conectar cobrança e conciliação automática** — Oficina
  - Situação: Pendente
  - Integrar credenciais e webhooks assinados após definir provedor. Hoje existem títulos e liquidações internas.

- [ ] **Homologar TEF e terminal de pagamento** — Power Data + adquirente
  - Situação: Pendente
  - Selecionar adquirente/terminal e integrar o protocolo homologado. O PDV interno está disponível.

- [ ] **Implementar e validar arquivo Sintegra** — Oficina + contador
  - Situação: Pendente
  - Definir obrigações aplicáveis e validar o arquivo com o responsável fiscal.

## Infraestrutura

- [ ] **Manter agentes agendados sem navegador aberto na nuvem** — Power Data
  - Situação: Pendente
  - Docker executa a agenda com o servidor ligado. Na prévia Vercel a agenda é processada enquanto a aplicação está aberta; falta um worker/agendador permanente.

- [ ] **Armazenamento e recuperação de produção** — Power Data
  - Situação: Pendente
  - Definir banco, armazenamento de anexos, retenção e ensaio de restauração. Prévia: 3 MB por arquivo e 64 MB por espaço.

- [ ] **Isolar empresas independentes e configurar domínio** — Power Data
  - Situação: Pendente
  - Filiais estão no mesmo espaço. Empresas independentes exigem isolamento de dados e permissões por tenant.

## Conectar contas

- [ ] **Ativar loja e pagamento on-line, se necessário** — Power Data
  - Situação: Pendente
  - Catálogo, reserva, pedido e entrega disponíveis. Gateway depende de conta, integração e validação de webhooks.

## Validação final

- [ ] **Importar dados reais e conferir saldos iniciais** — Oficina + usuário
  - Situação: Pendente
  - Exportar do sistema anterior, importar planilhas e conferir clientes, estoque, financeiro e ordens.

- [ ] **Executar um atendimento completo com o usuário** — William + Power Data
  - Situação: Pendente
  - Voz, OS, peça faltante, fornecedor, recebimento, execução, comissão, cobrança e entrega; usar homologação para serviços externos.

# Entrega 0.4.0 — Oficina

## O que foi entregue

- [x] Recolher e expandir no mesmo rodapé da barra lateral.
- [x] Principal, Gestão, Cadastros e Configurações; grupos recolhíveis.
- [x] Minha Conta no topo direito, perfil e preferências persistidos por usuário.
- [x] Foto no card de OS, dados à esquerda, placa/cor e data/valor preservados.
- [x] Estoque com fotos, lista/cards, ordenação e filtros com teclado.
- [x] Editor de planilhas com faixa de opções, barra de valores, abas abaixo e colagem em bloco.
- [x] Cinco agentes operacionais, execução, relatório, histórico, agenda e preparação de propostas.
- [x] IA configurável e consultas às planilhas/agentes/regras de comissão.
- [x] Critérios condicionais de comissão sem reescrever OS anteriores.
- [x] Validação de documento e telefone dos fornecedores.
- [x] Checklist interativo com responsáveis, observações, contas e download.
- [x] Dados de demonstração com duas OS, dois veículos, duas peças com fotos, fornecedores/cotações, compra interna e planilha.

## Verificação

143 testes funcionais aprovados, incluindo PostgreSQL real em container isolado. 52 verificações no navegador aprovadas, cobrindo desktop, 390 px, 320 px, preferências, fotos, filtros, edição/colagem de planilha, agentes e checklist. Sem erros JavaScript observados.

Backup local e de produção antes da atualização. A migração foi ensaiada em cópia isolada da base. Os cinco clientes, cinco veículos, doze peças, cinco orçamentos, três OS, seis registros financeiros e um rascunho fiscal anteriores permaneceram preservados; a demonstração é acrescentada sem substituí-los.

## Limites e pendências

Consulte [Checklist-Oficina.md](Checklist-Oficina.md) ou Configurações → Checklist de implantação. A marcação da equipe não ativa uma conexão. IA livre requer modelo/credencial; placas requerem provedor. Fiscal, bancos, TEF, SEFAZ e Sintegra dependem de integração/homologação. Em Vercel, a agenda é processada enquanto o aplicativo permanece aberto; Docker processa enquanto o servidor está ligado.

As planilhas não têm um motor de recálculo de fórmulas, macros ou todos os recursos do Excel. O original é preservado. O XLSX atual contém os valores editados.

## Fontes técnicas e imagens de demonstração

- [Receita Federal — CNPJ alfanumérico](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/acoes-e-programas/programas-e-atividades/cnpj-alfanumerico).
- [Receita Federal / Serpro — cálculo do dígito verificador](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/publicacoes/documentos-tecnicos/cnpj/manual-dv-cnpj.pdf).
- [SENATRAN — consulta RENAVAM](https://www.gov.br/pt-br/servicos/consultar-dados-de-veiculo-na-base-renavam): a consulta cidadã exige autenticação, RENAVAM, placa e documento do proprietário; não é uma API pública de foto por placa.
- [OpenRouter — documentação](https://openrouter.ai/docs/quickstart): conexão por API compatível, com credencial e modelo escolhidos pelo titular.
- Gol ilustrativo: [Volkswagen Gol Hatchback Mk7](https://commons.wikimedia.org/wiki/File:Volkswagen_Gol_Hatchback_Mk7.jpg), Bull-Doser, domínio público. A foto não representa o veículo de um cliente real.
- Filtro ilustrativo: [Bosch Oil Filter](https://commons.wikimedia.org/wiki/File:Bosch_Oil_Filter.JPG), Schumi4ever, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Arquivo sem alteração; redimensionado pelo navegador. Créditos também exibidos no estoque.

A execução desta entrega foi realizada pelo Remote Desktop Commander na máquina Windows, sem invocar Codex CLI ou delegar tarefas a agentes de desenvolvimento.

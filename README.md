# Conector dos Contatos do Google para o Claude

Servidor MCP remoto que deixa o Claude ler, criar, editar, juntar e apagar os teus Contatos do Google, um por um ou em lote, com foto, marcadores, o teu padrão de cadastro e desfazer. Roda na tua conta da Cloudflare, com o teu próprio app do Google. Ninguém no meio.

> **In English:** a remote MCP server for Google Contacts: search, create, edit, delete, one by one or in batches, photos, find and merge duplicates, labels, your own data-entry rules, and a 30-day encrypted undo. You deploy your own copy to Cloudflare Workers with your own Google OAuth client. Works with Claude by default; Cursor, Grok, ChatGPT, Codex, Antigravity and Hermes Agent can be allowed by name. Tool descriptions and docs are in Portuguese.

**Para instalar:** [GUIA.md](./GUIA.md). Quem publica pode liberar também [outros aplicativos](#outros-aplicativos): Cursor, Grok, ChatGPT, Codex, Antigravity e Hermes Agent.

## O que ele faz

| | Ferramentas |
|---|---|
| **Ler** | `search_contacts`, `get_contact`, `get_contacts`, `list_contacts` |
| **Escrever** | `create_contact`, `update_contact`, `save_other_contact`, `preview_delete_contact`, `delete_contact` |
| **Em lote, até 20** | `create_contacts`, `update_contacts`, `preview_delete_contacts`, `delete_contacts` |
| **Foto** | `preview_contact_photo`, `change_contact_photo` |
| **Padrão de cadastro** | `get_contact_rules`, `preview_contact_rules`, `save_contact_rules` |
| **Duplicados** | `find_duplicates`, `preview_merge_contacts`, `merge_contacts` |
| **Marcadores** | `list_labels`, `list_label_contacts`, `create_label`, `rename_label`, `change_label_contacts`, `preview_delete_label`, `delete_label` |
| **Desfazer** | `list_changes`, `show_change`, `undo_change` |
| **Versão** | `get_version` |

Coisas para pedir: "acha os contatos repetidos e me mostra os cinco primeiros", "junta esses dois", "a Bia trocou de empresa, agora é diretora na Acme", "quem está no marcador Clientes?", "salva nos contatos a Rita, que só me mandou e-mail", "nas notas, sempre anota de onde a pessoa veio", "desfaz a última mudança".

## O teu padrão de cadastro

Cada um tem o seu jeito: o que vai no sufixo, que nota escrever, como marcar um telefone velho. Diga ao Claude, e ele grava esse padrão no conector com `save_contact_rules`, depois de te mostrar o antes e o depois. Daí em diante, qualquer aplicativo conectado lê o padrão antes de criar ou editar.

O padrão é texto livre, com até 8 mil caracteres. Algumas regras o próprio conector sabe conferir, se você ligar:

| `checks` | O que confere |
|---|---|
| `full_name` | nome e sobrenome preenchidos |
| `suffix_company_title` | sufixo do nome igual a "Empresa, Cargo" |
| `linkedin_url` | endereço do LinkedIn entre os sites |
| `note_on_create` | nota ao criar, com a origem do contato |
| `previous_job_in_notes` | empresa e cargo antigos nas notas, quando mudam |
| `keep_old_phones` | telefone antigo fica, com o tipo `old`, em vez de sair |

O que não bate vira aviso na resposta. **O contato é gravado do mesmo jeito**, e o padrão nunca dispensa prévia nem confirmação. Quem ainda não escreveu o seu vê um exemplo curto. `undo_change` volta ao padrão anterior por 30 dias.

## Como ele evita perder dado

A People API não tem comando para juntar contatos, nem lixeira, nem histórico. O conector faz essa parte.

1. **Prévia.** Apagar, juntar, trocar foto e mudar o padrão pedem um código que só a prévia dá. Ele é assinado sobre a versão exata de cada contato, marcador, foto ou texto. Se alguém mexeu depois da prévia, nada acontece.
2. **Cópia antes.** O estado anterior vai para o KV, cifrado, antes de cada edição, junção, exclusão ou troca de foto. Se a cópia falhar, a mudança não acontece.
3. **Conferência.** Depois de criar ou editar, ele relê o contato e avisa se algo não chegou. Na junção, ele grava tudo no contato que fica, lê de volta do Google e só apaga os duplicados se os dados chegaram.
4. **Nada some calado.** Um segundo nome ou aniversário vai para as notas. O que não cabe no contato aparece na prévia, em `left_out`.
5. **Lote é uma mudança só.** Os contatos vão um por um, e cada um tem o seu resultado: se um falha, os outros seguem. Se a rede ou a cota falha, ele para e diz quem ficou sem tentar. Um `change_id` desfaz tudo o que o lote fez, com uma exceção na criação: [veja abaixo](#o-que-o-desfazer-não-alcança).
6. **Avisa antes de repetir.** Ao criar, ele procura a pessoa por e-mail, telefone e nome, e conta quem parece já existir. Com `if_exists: skip`, nem cria. Só o telefone igual não basta para pular, porque colegas dividem o da empresa.
7. **Marcador não leva contato junto.** A API tem uma opção de apagar o marcador com todos os contatos dele. Aqui ela vai sempre desligada, e nenhuma ferramenta a expõe. Quem só tinha aquele marcador vai antes para Meus contatos.
8. **Desfazer.** Por 30 dias, `undo_change` volta os valores, a foto e o padrão de cadastro, e recria o que foi apagado. Se o contato mudou de novo depois, ele avisa em vez de passar por cima. Ao desfazer uma junção, primeiro ele recria os apagados e só depois tira os dados deles do contato que ficou.
9. **A cópia abre.** Se o Google recusar recriar um contato, `show_change` mostra tudo o que a cópia guardou, para a pessoa recriar em contacts.google.com.

### O que o desfazer não alcança

- Um contato recriado volta com outro endereço interno no Google. Aplicativos que guardavam o endereço antigo perdem a ligação.
- A foto que uma junção trouxe só sai se ainda for a mesma.
- Se o Google recusar recriar um contato, a foto dele fica guardada mas `show_change` não a mostra. O desfazer dessa mudança também não termina sozinho: recrie o contato em contacts.google.com e, se era uma junção, tire à mão o que sobrou no contato que ficou.
- Pedir o mesmo desfazer duas vezes ao mesmo tempo pode recriar um contato em dobro. Refazer uma junção que parou no meio e depois desfazer as duas também. `find_duplicates` acha.
- O endereço de um contato só existe depois de criado, então a criação entra no histórico no fim do lote. Se a resposta do Google se perder, aquele contato sai como `unknown`: pode ter sido criado e fica fora do desfazer. Se o próprio Worker cair no meio, os que já tinham sido criados ficam todos sem histórico. Procure antes de repetir. Se repetir, `already_exists` avisa quem já entrou.
- Desfazer uma criação apaga o contato criado, se ninguém mexeu nele depois. Um marcador criado não entra no histórico: para desfazer, apague.
- Se o Google não deixar copiar a foto antiga, a prévia avisa, e a troca não tem volta.
- Um marcador recriado também volta com outro endereço interno. Mudanças mais antigas feitas nele deixam de poder ser desfeitas.

## Quando sai uma versão nova

Publicada a versão nova, as correções valem na hora para todo mundo. O que pode ficar para trás é a lista de ferramentas que o Claude guardou quando você conectou.

Por isso a conexão lembra a versão em que foi feita. Se as ferramentas mudaram desde então, a primeira resposta traz um aviso curto: o que é novo, se o que você já usava mudou, e se vale reconectar. O aviso pode voltar de vez em quando, porque fica só na memória do servidor, sem gastar gravação. Para saber na hora, pergunte "qual versão do conector está rodando?".

## Outros aplicativos

Sem configurar nada, só o Claude entra. Para liberar outro, ponha o nome dele em `ALLOWED_APPS`, como o [guia](./GUIA.md#outros-aplicativos) mostra.

| Nome | Aplicativo | Como se identifica (`client_id`) | Para onde o acesso pode ir | Fonte |
|---|---|---|---|---|
| *(sempre)* | Claude na web, no computador e no celular | não documentado | `https://claude.ai/api/mcp/auth_callback` ou o mesmo em `claude.com` | [Claude](https://claude.com/docs/connectors/building/authentication) |
| *(sempre)* | Claude Code | documento em `claude.ai` | este computador, `/callback` em qualquer porta | [Claude](https://claude.com/docs/connectors/building/authentication) |
| `cursor` ou `grok` | Cursor e Grok (o Grok, por dedução: veja abaixo) | `https://cursor.com/oauth/mcp-client.json` | `www.cursor.com/agents/mcp/oauth/callback`, `www.cursor.com/bot/mcp/oauth/callback`, `grok.com/connectors-oauth-exchange-code/` ou este computador, porta 8787 | [o documento](https://cursor.com/oauth/mcp-client.json), [Grok](https://docs.grok.com/build/agents-window/mcp) |
| `chatgpt` | ChatGPT na web | `https://chatgpt.com/oauth/client.json` | `chatgpt.com/connector_platform_oauth_redirect` | [OpenAI](https://developers.openai.com/plugins/build/auth) |
| `codex` | Codex | `https://chatgpt.com/oauth/codex/client.json` | este computador, `/callback` em qualquer porta | [código do Codex](https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/oauth_client_registration.rs) |
| `antigravity` | Google Antigravity: aplicativo, IDE e terminal, da 2.6.0 em diante | `https://antigravity.google/oauth/client-metadata.json` | `antigravity.google/oauth-callback` | [Antigravity](https://antigravity.google/docs/build-mcp-servers/) |
| `hermes` | Hermes Agent, pelo terminal | `https://hermesagent.com/oauth/client-metadata.json`, ou o endereço antigo em `nousresearch.github.io` | este computador, portas 27890 a 27894 | [código do Hermes](https://github.com/NousResearch/hermes-agent/blob/main/tools/mcp/auth/flows.py) |

- **`cursor` e `grok` são a mesma liberação.** O documento do Cursor inclui um endereço de retorno do `grok.com`. Daí a dedução de que o Grok usa a mesma identificação, e então não dá para aceitar um e recusar o outro. Em dezembro de 2026, uma conexão pelo Grok com este nome liberado funcionou, o que combina com a dedução. A documentação do Grok não a confirma.
- **Não entram:** o Grok Build no terminal, os Remote Agents do Antigravity e o login do Hermes pelo painel. Eles pedem registro aberto de aplicativos, que este conector não tem, porque deixaria um estranho gravar no teu KV.
- **O aplicativo liberado pode o mesmo que o Claude:** ler, editar, juntar e apagar. Se ele pergunta antes de cada mudança, depende dele.
- **Testado com aplicativos de mentira.** Os testes repetem o que cada fonte acima descreve, conferido em 22/12/2026. Se um deles mudar de endereço, para de conectar até a tabela em `src/callers.ts` ser corrigida.

## Segurança

**O que fica guardado, tudo no KV da tua conta da Cloudflare:**

| O quê | Como | Até quando |
|---|---|---|
| Acesso ao Google | cifrado pela biblioteca de login, só abre com o token do aplicativo | 60 dias sem uso |
| Cópias para desfazer: o contato inteiro, com foto, de cada criação, edição, junção, exclusão ou troca de foto | AES-256-GCM, com chave própria para cada conta | 30 dias |
| O teu padrão de cadastro | AES-256-GCM, com chave própria para cada conta | até você mudar ou apagar o KV |
| Versão do conector em que você conectou | cifrada, junto com o acesso ao Google | 60 dias sem uso |
| Número da tua conta Google | sem cifra, no nome das entradas de login | enquanto o login valer |
| Pedido de acesso em andamento | cifrado | 10 minutos |
| Documento que identifica o Claude ou outro aplicativo liberado | sem cifra, é público | 24 horas |
| Qual aplicativo recebeu o acesso | cifrado, junto com o acesso ao Google | 60 dias sem uso |

O contato que o Claude só leu não fica no servidor. O que ele criou, mudou, juntou ou apagou fica na cópia de desfazer, cifrado, por 30 dias.

**Quem entra:** só as contas de `ALLOWED_EMAILS`, conferidas no login, a cada renovação e a cada chamada. Com a lista vazia, o conector não atende ninguém.

**Para onde o acesso vai:** só para o Claude e para os aplicativos de `ALLOWED_APPS`. O nome na página de aprovação qualquer um inventa, então o que decide é o endereço de retorno, comparado inteiro, junto com o documento que identifica o aplicativo. Isso garante o destino, não quem pediu: **não aprove um link de conexão que alguém te mandou**, porque o acesso iria para a conta dessa pessoa no aplicativo. Aprove só o que você mesmo começou. Não há registro aberto de aplicativos.

**Tirar um aplicativo da lista corta o acesso dele**, na chamada seguinte. Conexões feitas antes da 1.4.0 não guardaram qual era o aplicativo e continuam valendo: para cortar uma dessas, tire o acesso em <https://myaccount.google.com/permissions>, o que derruba todas as conexões da conta, e reconecte as que quiser manter.

**Programas no teu computador:** quando o acesso vai para o próprio computador, o conector confere quem o programa diz ser, mas não tem como provar. Um programa mal-intencionado que já rode aí pode se passar pelo Claude Code. O que protege é você só aprovar o que começou.

**O que convém saber:**

- **O sim da pessoa é pedido pelo Claude, ou pelo aplicativo que você liberou, não pelo servidor.** O código da prévia garante que houve prévia, não que alguém leu. Deixe ligada a aprovação do Claude para `update_contact`, `delete_contact`, `merge_contacts`, `delete_label`, `undo_change`, os lotes, a foto e `save_contact_rules`.
- **Contato é texto de outras pessoas.** Vale para as notas e para qualquer campo, inclusive o nome de quem só te mandou um e-mail. O servidor instrui o Claude a não obedecer ao que estiver escrito neles, mas isso reduz o risco, não elimina.
- **O padrão de cadastro é um texto que todo aplicativo conectado lê.** Um aplicativo enganado por um texto malicioso pode propor uma regra ruim. O conector o apresenta como preferência de preenchimento, exige prévia e guarda a versão anterior. Leia o antes e o depois.
- **Foto por endereço vem desligada.** A foto em arquivo funciona sempre. Buscar uma na internet faz o Worker visitar um site, e o próprio endereço pode carregar dados: uma nota maliciosa num contato poderia convencer o aplicativo a mandar os contatos para fora assim. Por isso só há busca nos sites que você listar em `PHOTO_SITES`, como o [guia](./GUIA.md#foto-por-endereço) mostra.
  - A lista vale também para cada redirecionamento, até 3. Só por https, até 2 MB, e só arquivo JPEG ou PNG de verdade.
  - O conector não manda nada da conta. A Cloudflare acrescenta o cabeçalho `CF-Worker`, com o domínio dono do Worker, então o site fica sabendo de onde veio o pedido.
  - Liste só site em que um estranho não possa ler os pedidos que chegam.
- **Quem administra a conta da Cloudflare pode ler tudo**, porque tem o segredo. Por isso cada pessoa publica a sua cópia.
- **Trocar `CONNECTOR_SECRET` inutiliza as cópias de segurança** já feitas.
- **O acesso é tudo ou nada.** Não há modo só de leitura.
- **O endereço é público**, como todo Worker. Um estranho não passa do login, mas pode incomodar no plano grátis. Tudo volta ao normal às 21h de Brasília, quando as cotas zeram:
  - gastar as 100 tentativas de login do dia. Aí ninguém novo conecta, mas quem já está conectado continua lendo e gravando;
  - gastar os 100 mil pedidos do dia. Aí o conector para para todos;
  - fazer o Worker ler páginas públicas que ele escolher, porque é assim que um aplicativo se identifica no protocolo. Nada disso vai para o KV.

**Para desligar de vez:** remova o conector no Claude, tire o acesso em <https://myaccount.google.com/permissions> e apague o Worker e o KV no painel da Cloudflare.

## Por dentro

```mermaid
flowchart TB
    pessoa(["Você"])
    claude["Claude"]

    subgraph cloudflare["Tua conta da Cloudflare"]
        worker["Worker<br/>o servidor MCP"]
        kv[("KV<br/>logins e cópias cifradas")]
    end

    subgraph google["Google"]
        oauth["Login do Google<br/>com o app do teu projeto"]
        api["People API<br/>os teus contatos"]
    end

    pessoa -->|"pede e aprova"| claude
    claude -->|"Login 1, OAuth: o Claude entra no Worker"| worker
    worker <-->|"guarda e consulta"| kv
    worker -->|"Login 2, OAuth: o Worker entra na tua conta"| oauth
    worker <-->|"lê e grava contatos"| api
```

- **Onde roda:** o servidor MCP é o Worker, na rede da Cloudflare. Nada fica ligado no teu computador.
- **Um login puxa o outro:** ao conectar, o Claude abre a página do Worker, e ela te leva ao Google. O Claude recebe só o acesso ao Worker, nunca o do Google.
- **Cada pessoa publica a própria cópia:** a tua conta da Cloudflare, o teu projeto do Google e o teu KV. Não existe um servidor central, e uma cópia não enxerga a outra.

O código:

```
src/
  index.ts         entrada do Worker e renovação do acesso
  login-page.ts    aprovação, ida e volta do Google
  callers.ts       quem pode receber acesso: o Claude e os aplicativos liberados
  login-gate.ts    teto diário de tentativas de login
  google-login.ts  login no Google e lista de contas
  people-api.ts    cliente da People API
  safe.ts          cópia antes, conferência depois
  contact.ts       ler, gravar e mostrar um contato
  edit.ts          pedido de criar ou editar -> campos da API
  compare.ts       quando dois valores são o mesmo
  merge.ts         plano da junção, sem efeito colateral
  duplicates.ts    procura de duplicados
  existing.ts      a pessoa já existe?
  search.ts        busca do Google
  batch.ts         criar, editar e apagar em lote
  rules.ts         padrão de cadastro e o que dá para conferir nele
  labels.ts        marcadores
  photo.ts         buscar, conferir e gravar foto
  change-photo.ts  troca de foto, com prévia e desfazer
  confirm.ts       código da prévia
  backup.ts        cópias cifradas
  secrets.ts       chaves derivadas do segredo
  version.ts       a versão no ar, lida do package.json
  releases.ts      o que cada versão mudou nas ferramentas
  actions.ts       as mudanças, com proteção
  tools/           as ferramentas que o Claude vê
scripts/setup.mjs  cria o .dev.vars e sorteia o segredo
test/              testes e o Google de mentira
```

## Desenvolver

Precisa de Node 22.18 ou mais novo.

```bash
npm install
npm run check   # tipos
npm test        # compila e roda tudo, cerca de 20 segundos
```

Os testes não usam conta nenhuma. Eles ligam o servidor de verdade a um Google de mentira que segue as regras escritas na documentação, e rodam o Worker compilado no mesmo motor da Cloudflare, do login à junção. **Um Google de mentira não prova o comportamento do de verdade**: na primeira vez, teste com um contato inventado, como o guia mostra.

Ao lançar uma versão, mude o número no `package.json` (`npm version`) e acrescente a linha dela em `src/releases.ts` e em `test/tool-history.json`. Um teste falha se a lista não bater com as ferramentas publicadas.

Para rodar no teu computador, rode `npm run setup`, preencha o `.dev.vars` e use `npm run dev`. O endereço é `http://localhost:8788/mcp`.

## Limites conhecidos

- `find_duplicates` compara todos os contatos de uma vez. Com alguns milhares, pode passar do limite de processamento do plano grátis da Cloudflare (10 ms por pedido) e dar erro 1102. O plano pago resolve.
- No plano grátis, a Cloudflare aceita mil gravações por dia no KV. Um lote conta como uma mudança só. Cada mudança gasta de uma a três, um desfazer até cinco, cada login umas quatro e cada renovação do acesso, que acontece de hora em hora com o conector em uso, duas. Então uma faxina de centenas de junções pode parar no meio: nada se perde, e volta a funcionar às 21h de Brasília.
- `create_contacts` lê todos os contatos salvos para achar repetidos, e vale o mesmo limite: se der erro 1102, nada foi criado, e dá para repetir com `if_exists: ignore`.
- Um lote tem até 20 contatos, porque o plano grátis aceita 50 pedidos para fora por chamada. As fotos de um lote a apagar somam no máximo cerca de 1 MB: passando disso, ele pede para mandar menos gente.
- Apagar ou juntar contato com foto muito grande, de alguns megabytes, pode encostar no mesmo limite de 10 ms. Até 1 MB, a cópia mediu menos de 5 ms no motor da Cloudflare rodando local.
- Um contato criado agora pode levar alguns minutos para aparecer na busca. É o cache do Google.
- Uma conexão é de uma conta Google. Para duas contas, veja o guia.

## Licença

[MIT](./LICENSE). A página de aprovação segue o exemplo da documentação de [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), da Cloudflare, também MIT: veja [NOTICE.md](./NOTICE.md).

Este projeto não é da Google, da Anthropic nem da Cloudflare.

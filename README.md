# Conector dos Contatos do Google para o Claude

Servidor MCP remoto que deixa o Claude ler, criar, editar, juntar e apagar os teus Contatos do Google, com marcadores e desfazer. Roda na tua conta da Cloudflare, com o teu próprio app do Google. Ninguém no meio.

> **In English:** a remote MCP server for Google Contacts: search, create, edit, delete, find and merge duplicates, labels, and a 30-day encrypted undo. You deploy your own copy to Cloudflare Workers with your own Google OAuth client. Tool descriptions and docs are in Portuguese.

**Para instalar:** [GUIA.md](./GUIA.md).

## O que ele faz

| | Ferramentas |
|---|---|
| **Ler** | `search_contacts`, `get_contact`, `list_contacts` |
| **Escrever** | `create_contact`, `update_contact`, `preview_delete_contact`, `delete_contact` |
| **Duplicados** | `find_duplicates`, `preview_merge_contacts`, `merge_contacts` |
| **Marcadores** | `list_labels`, `list_label_contacts`, `create_label`, `rename_label`, `change_label_contacts`, `preview_delete_label`, `delete_label` |
| **Desfazer** | `list_changes`, `undo_change` |

Coisas para pedir: "acha os contatos repetidos e me mostra os cinco primeiros", "junta esses dois", "a Bia trocou de empresa, agora é diretora na Acme", "quem está no marcador Clientes?", "desfaz a última mudança".

## Como ele evita perder dado

A People API não tem comando para juntar contatos, nem lixeira, nem histórico. O conector faz essa parte.

1. **Prévia.** Apagar e juntar pedem um código que só a prévia dá. Ele é assinado sobre a versão exata de cada contato ou marcador. Se alguém mexeu depois da prévia, nada acontece.
2. **Cópia antes.** O estado anterior vai para o KV, cifrado, antes de cada edição, junção ou exclusão. Se a cópia falhar, a mudança não acontece.
3. **Conferência.** Na junção, ele grava tudo no contato que fica, lê de volta do Google e só apaga os duplicados se os dados chegaram.
4. **Nada some calado.** Um segundo nome ou aniversário vai para as notas. O que não cabe no contato aparece na prévia, em `left_out`.
5. **Marcador não leva contato junto.** A API tem uma opção de apagar o marcador com todos os contatos dele. Aqui ela vai sempre desligada, e nenhuma ferramenta a expõe. Quem só tinha aquele marcador vai antes para Meus contatos.
6. **Desfazer.** Por 30 dias, `undo_change` volta os valores e recria o que foi apagado. Se o contato mudou de novo depois, ele avisa em vez de passar por cima.

### O que o desfazer não alcança

- Um contato recriado volta com outro endereço interno no Google. Aplicativos que guardavam o endereço antigo perdem a ligação.
- A foto que uma junção trouxe só sai se ainda for a mesma.
- Contatos e marcadores criados não entram no histórico: para desfazer, apague.
- Um marcador recriado também volta com outro endereço interno. Mudanças mais antigas feitas nele deixam de poder ser desfeitas.

## Segurança

**O que fica guardado, tudo no KV da tua conta da Cloudflare:**

| O quê | Como | Até quando |
|---|---|---|
| Acesso ao Google | cifrado pela biblioteca de login, só abre com o token do Claude | 60 dias sem uso |
| Cópias para desfazer | AES-256-GCM, com chave própria para cada conta | 30 dias |
| Registro do aplicativo que conectou | nome e endereço de retorno | 90 dias |

Os contatos em si não ficam no servidor. Eles passam por ele a caminho do Claude.

**Quem entra:** só as contas de `ALLOWED_EMAILS`, conferidas no login, a cada renovação e a cada chamada. Com a lista vazia, o conector não atende ninguém.

**O que convém saber:**

- **O sim da pessoa é pedido pelo Claude, não pelo servidor.** O código da prévia garante que houve prévia, não que alguém leu. Deixe ligada a aprovação do Claude para `update_contact`, `delete_contact`, `merge_contacts`, `delete_label` e `undo_change`.
- **Notas de contato são texto de outras pessoas.** O servidor instrui o Claude a não obedecer ao que estiver escrito nelas, mas isso reduz o risco, não elimina.
- **Quem administra a conta da Cloudflare pode ler tudo**, porque tem o segredo. Por isso cada pessoa publica a sua cópia.
- **Trocar `CONNECTOR_SECRET` inutiliza as cópias de segurança** já feitas.
- **O endereço é público**, como todo Worker. Um estranho não passa do login, mas pode gastar a cota gratuita de pedidos.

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
  google-login.ts  login no Google e lista de contas
  people-api.ts    cliente da People API
  contact.ts       ler, gravar e mostrar um contato
  edit.ts          pedido de criar ou editar -> campos da API
  compare.ts       quando dois valores são o mesmo
  merge.ts         plano da junção, sem efeito colateral
  duplicates.ts    procura de duplicados
  labels.ts        marcadores
  photo.ts         foto do contato
  confirm.ts       código da prévia
  backup.ts        cópias cifradas
  secrets.ts       chaves derivadas do segredo
  actions.ts       as mudanças, com proteção
  tools/           as ferramentas que o Claude vê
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

Para rodar no teu computador, copie `.dev.vars.example` para `.dev.vars`, preencha e use `npm run dev`. O endereço é `http://localhost:8788/mcp`.

## Limites conhecidos

- `find_duplicates` compara todos os contatos de uma vez. Com alguns milhares, pode passar do limite de processamento do plano grátis da Cloudflare (10 ms por pedido) e dar erro 1102. O plano pago resolve. O resto é leve.
- Um contato criado agora pode levar alguns minutos para aparecer na busca. É o cache do Google.
- Uma conexão é de uma conta Google. Para duas contas, veja o guia.

## Licença

[MIT](./LICENSE). A página de aprovação segue o exemplo da documentação de [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), da Cloudflare, também MIT: veja [NOTICE.md](./NOTICE.md).

Este projeto não é da Google, da Anthropic nem da Cloudflare.

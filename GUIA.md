# Publicar e conectar

Os comandos são para o terminal do Linux ou do Mac. No Windows, use o WSL.

Você vai precisar de Node 22.18 ou mais novo, uma conta na Cloudflare (o plano grátis serve para começar) e uma conta Google.

São cinco passos, nesta ordem, porque cada um usa o resultado do anterior.

## 1. Publicar na Cloudflare

Na pasta do projeto:

```bash
npm install
npm test
npx wrangler login
npx wrangler deploy
```

O `login` abre o navegador. O `deploy` cria o banco KV e o contador de logins sozinho, anota o id dele em `wrangler.jsonc` e mostra o endereço, parecido com:

```
https://google-contacts-connector.SEU-SUBDOMINIO.workers.dev
```

Guarde esse endereço numa variável, que os próximos comandos usam:

```bash
URL=https://google-contacts-connector.SEU-SUBDOMINIO.workers.dev
curl $URL
```

A resposta certa agora é `Conector publicado. Falta definir: ...`. Se é a tua primeira vez com Workers, o endereço pode levar uns minutos para responder.

## 2. Criar o app no Google

Tudo em <https://console.cloud.google.com>.

1. **Projeto:** crie um, por exemplo `contatos-claude`.
2. **People API:** em **APIs e serviços > Biblioteca**, procure `Google People API` e clique em **Ativar**.
3. **Tela de consentimento:** em **Google Auth Platform**, clique em começar e preencha nome do app e e-mail. Em **Público-alvo**, escolha **Externo**.
4. **Permissões:** em **Acesso a dados > Adicionar ou remover escopos**, cole no campo de escopos manuais:

   ```
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/contacts
   https://www.googleapis.com/auth/contacts.other.readonly
   ```

5. **Quem pode entrar:** em **Público-alvo**, escolha um dos dois:
   - **Publicar app:** o acesso não vence toda semana. O Google mostra um aviso de app não verificado na hora de conectar. Como o app é teu, siga em **Avançado > Acessar**.
   - **Deixar em teste:** adicione as contas em **Usuários de teste**. Nesse modo o Google derruba o acesso a cada 7 dias, e você precisa reconectar.
6. **Cliente:** em **Clientes > Criar cliente**, tipo **Aplicativo da Web**. Em **URIs de redirecionamento autorizados**, ponha o endereço do passo 1 com `/callback` no fim:

   ```
   https://google-contacts-connector.SEU-SUBDOMINIO.workers.dev/callback
   ```

   Deixe a janela aberta: o ID e a chave secreta vão no próximo passo.

## 3. Guardar os segredos

```bash
npm run setup
```

Ele cria o arquivo `.dev.vars`, com o `CONNECTOR_SECRET` já sorteado. Abra o arquivo num editor de texto e preencha:

- `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET`, do passo 2;
- `ALLOWED_EMAILS`, com as contas Google que podem usar o conector, separadas por vírgula.

Envie e confira:

```bash
npx wrangler secret bulk .dev.vars
curl -s -o /dev/null -w "%{http_code}\n" $URL/mcp
```

A resposta certa é `401`: o conector está no ar e pede login. O `.dev.vars` está no `.gitignore`. Não o envie a ninguém.

## 4. Conectar no Claude

1. Em **Configurações**, abra a parte de conectores e escolha adicionar um **conector personalizado**.
2. Nome: `Contatos do Google`. Endereço: o do passo 1 com `/mcp` no fim. Deixe os campos avançados vazios.
3. Clique em **Conectar**, aprove na página do conector e entre com a conta Google. **Deixe marcada a caixa que permite ver, editar e excluir contatos.**

Deixe ligada a aprovação do Claude para as ferramentas que mudam ou apagam.

## 5. Testar com um contato inventado

Antes de mexer em contato de verdade, peça ao Claude, um de cada vez:

1. "Cria dois contatos de teste: Teste Um, com o e-mail um@example.com, e Teste Um, com o telefone +55 11 90000-0001."
2. "Mostra a prévia de juntar os dois."
3. "Pode juntar."
4. "Desfaz essa junção."
5. "Apaga os dois contatos de teste."

Confira em <https://contacts.google.com> depois dos passos 3 e 4. Se algo sair diferente da prévia, pare e veja os logs.

## O teu padrão de cadastro

Conte ao Claude como você gosta dos contatos, por exemplo:

> Grava este padrão no conector de contatos: no sufixo do nome vai "Empresa, Cargo". Sempre com o LinkedIn. Nas notas, de onde a pessoa veio e quando. Se ela trocar de empresa, a antiga vai para as notas, como "ex ...". Liga as conferências que servirem.

Ele mostra o antes e o depois e espera o teu sim. Para mudar uma regra, peça do mesmo jeito. Para voltar atrás, "desfaz a mudança no padrão". Para conferir, "qual é o meu padrão de cadastro?".

## Outros aplicativos

Só o Claude entra, até você liberar outro. **O aplicativo liberado pode ler, editar e apagar os contatos**, igual ao Claude.

1. No `.dev.vars`, acrescente os nomes, separados por vírgula:

   ```
   ALLOWED_APPS=cursor, chatgpt
   ```

   Os nomes são `cursor` (ou `grok`, que é a mesma liberação), `chatgpt`, `codex`, `antigravity` e `hermes`. O Claude não precisa entrar na lista.
2. Envie, e confira se nenhum nome saiu errado:

   ```bash
   npx wrangler secret bulk .dev.vars
   curl -s $URL | grep ALLOWED_APPS
   ```

   O `curl` não deve mostrar nada. Se um nome estiver errado, ele diz qual. Vale na hora, sem novo deploy.
3. No aplicativo, adicione um servidor MCP remoto com o mesmo endereço do passo 4, com `/mcp` no fim, e deixe vazios os campos de ID e segredo de cliente. No Hermes Agent, use `auth: oauth` e conecte pelo terminal, no mesmo computador do navegador, com `hermes mcp login`.

Para tirar um aplicativo, apague o nome e envie de novo. O acesso dele para na chamada seguinte. Para tirar todos, deixe a linha `ALLOWED_APPS=claude`: apagar a linha do arquivo não apaga o que já foi enviado.

**Acrescentar um que não está na lista:** ele precisa se identificar por um documento público (CIMD, *Client ID Metadata Document*). Ache na documentação oficial dele o endereço do documento e os endereços de retorno, abra o documento e confira se os dois batem. Depois acrescente uma entrada em `APPS`, em `src/callers.ts`, e uma em `OTHERS`, em `test/worker.test.ts`, rode `npm test` e publique. Não copie o endereço da tela de erro nem de um link que você recebeu: é o que um estranho controlaria.

## Duas contas Google

Cada conexão é de uma conta. Ponha as duas em `ALLOWED_EMAILS`, repita o envio dos segredos e adicione o conector outra vez, entrando com a outra conta.

Se o Claude não aceitar o mesmo endereço duas vezes, publique uma segunda cópia com outro nome:

```bash
npx wrangler deploy --name google-contacts-connector-2
npx wrangler secret bulk .dev.vars --name google-contacts-connector-2
```

Depois acrescente o endereço novo, com `/callback`, ao mesmo cliente do Google.

## Se algo der errado

| O que aparece | O que fazer |
|---|---|
| `redirect_uri_mismatch` | O endereço no cliente do Google precisa ser igual ao do Worker, com `/callback` no fim. |
| Faltou a permissão de contatos | Conecte de novo e deixe a caixa de contatos marcada. |
| Esta conta não pode usar o conector | O e-mail não está em `ALLOWED_EMAILS`. Corrija o `.dev.vars` e envie de novo. |
| Acesso bloqueado pelo administrador | A conta é de uma empresa que restringe aplicativos. Quem administra o Google Workspace precisa liberar. |
| Este aplicativo não pode usar o conector | O pedido não veio do Claude nem de um aplicativo liberado. Se foi você que começou, veja Outros aplicativos, acima. Se veio de um link que você recebeu, feche. |
| Muitas tentativas de conexão hoje | O teto diário de logins foi atingido. Tente depois das 21h de Brasília. |
| `CONNECTOR_SECRET` ainda é o valor de exemplo, ou é curto | Rode `npm run setup` e envie os segredos de novo. As cópias de desfazer feitas com o segredo antigo deixam de abrir. |
| Conector atualizado pela metade | Falta o `wrangler.jsonc` novo. Veja Atualizar, abaixo. |
| Parou depois de uma semana | O app do Google está em teste. Reconecte, ou publique o app no passo 2.5. |
| Erro 1102 ao procurar duplicados | Limite do plano grátis da Cloudflare. Veja os limites no README. |

Para ver os logs na hora: `npx wrangler tail`.

## Foto por endereço

Pôr foto a partir de um arquivo funciona sem configurar nada. Buscar a foto num endereço da internet vem desligado, porque o endereço pedido pode levar dados dos contatos para fora. Se você quiser ligar para algum site:

1. No `.dev.vars`, acrescente o nome exato do site que entrega a imagem, sem `https://` e sem o caminho. Separe vários por vírgula:

   ```
   PHOTO_SITES=fotos.example.com
   ```
2. Envie com `npx wrangler secret bulk .dev.vars`. Vale na hora. Se a opção não aparecer no aplicativo, desconecte e conecte de novo.

Um nome escrito errado não libera nada, e os subdomínios não entram junto. Liste só site em que você confia: nada de encurtador de endereço, de hospedagem aberta a qualquer um nem de serviço que mostra os pedidos que recebe. Para desligar, deixe `PHOTO_SITES=nenhum` e envie.

## Atualizar

1. Copie o `id` do KV que está no teu `wrangler.jsonc`.
2. Troque **todos** os arquivos do projeto pelos novos, não só o `src/`. O `.dev.vars` não vem no pacote e fica como está.
3. No `wrangler.jsonc` novo, ponha o `id`:

   ```jsonc
   "kv_namespaces": [{ "binding": "OAUTH_KV", "id": "O-TEU-ID" }],
   ```

   Se você publicou com outro nome, troque também o `name`.
4. Rode:

   ```bash
   npm install
   npm test
   npx wrangler deploy
   ```

Os segredos e o KV continuam os mesmos, e quem está conectado continua conectado. Sem o `id`, o deploy pode criar um KV vazio: todos precisariam conectar de novo, e as cópias de desfazer ficariam no antigo.

Para conferir, pergunte ao Claude "qual versão do conector de contatos está rodando?". A resposta diz também em qual versão você conectou e o que mudou. Se uma ferramenta nova não aparecer, desconecte e conecte de novo.

**Da 1.1 para a 1.2:** o `wrangler.jsonc` ganhou as partes `durable_objects` e `migrations`. Com o arquivo antigo, ninguém novo consegue conectar. Quem conectou na 1.1 e passar mais de 45 dias sem usar pode precisar conectar de novo. Depois de atualizar, faça uma conexão nova para conferir.

**Da 1.3 para a 1.4:** não há nada para configurar, e quem está conectado continua. Mudou uma coisa: antes, qualquer programa deste computador podia pedir acesso; agora, só o Claude Code e os que estiverem em `ALLOWED_APPS`. Se você usa o Cursor no computador, o Codex ou o Hermes Agent, libere o nome antes de conectar de novo.

**Da 1.4 para a 1.5:** não há segredo nem permissão nova, nada precisa ser configurado, e quem está conectado continua. As ferramentas novas podem só aparecer depois de desconectar e conectar de novo no aplicativo. Duas coisas mudaram no que já existia: `create_contact` agora confere se a pessoa já existe, o que pode levar uns dois segundos, e criar um contato passou a entrar no histórico.

**Se você voltar da 1.5 para a 1.4:** não use o desfazer em mudança feita na 1.5. A 1.4 não conhece quatro tipos: criação, edição em lote, foto e padrão de cadastro. Ela responde que desfez, não mexe em nada e marca a mudança como desfeita, e aí nem a 1.5 a desfaz mais. Desfaça o que precisar antes de voltar, ou volte para a 1.5 primeiro. Da 1.5 em diante, o conector recusa o tipo que não conhece.

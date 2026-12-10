# Sync de pastas do Mac

Um pequeno serviço em segundo plano mantém os arquivos `.md` de pastas escolhidas do Mac iguais às notas do app. Ele usa a mesma conta e o mesmo banco do app. No app, cada pasta aparece em **Pastas**, na barra lateral, e seus arquivos podem ser editados em qualquer aparelho.

## Comandos

Rode na pasta deste repositório:

```sh
node mac-sync/helper.js login          # e-mail e senha da conta (a senha fica no Keychain)
node mac-sync/helper.js add "<pasta>"  # sincroniza a pasta (antes faz uma cópia de segurança)
node mac-sync/helper.js dry-run        # mostra o que seria enviado, sem alterar nada
node mac-sync/helper.js install        # roda em segundo plano e ao entrar no Mac
node mac-sync/helper.js status         # configuração, estado do serviço e últimas linhas do log
node mac-sync/helper.js uninstall      # para e remove do login
```

Depois de usar `add` numa nova pasta, rode `install` de novo para reiniciar o serviço.

## O que acontece com os arquivos

- **Editar:** uma edição feita no Mac (VS Code, Obsidian, qualquer editor) ou no app chega ao outro lado em poucos segundos.
- **Criar no iPhone:** um arquivo criado no iPhone vira um arquivo novo na pasta. Se já existir um com o mesmo nome, o novo recebe o nome `Nome 2.md`.
- **Renomear:** no Mac ou no app. No app, edite o título da nota (ou use Renomear no menu ⋯): o arquivo é renomeado na mesma pasta. Se já existir um arquivo com o novo nome, nada é sobrescrito: o arquivo mantém o nome antigo e o app volta a mostrá-lo.
- **Excluir:** só no Mac. Um arquivo apagado no Mac some do app depois de alguns segundos. Nada vindo do app apaga arquivos.
- **Conflito:** quando o mesmo arquivo é editado nos dois lados ao mesmo tempo, as duas versões ficam guardadas. Uma delas vai para `Nome (conflito).md`.
- **Pasta inacessível ou vazia:** se a pasta não puder ser lida ou aparecer vazia de repente (disco desconectado, pasta movida), nada é apagado.
- **Arquivos ignorados:** pastas e arquivos que começam com ponto (como `.obsidian` e `.git`) e `node_modules`.

## Onde ficam as coisas

- **Configuração, estado e cópias de segurança:** `~/Library/Application Support/notas-sync/`
- **Log:** `~/Library/Logs/notas-sync.log`
- **Senha:** no Keychain, no item "Notas: sync de pastas"

## Limite atual

Todas as notas do app ficam no armazenamento local do navegador, que tem alguns MB. Pastas pequenas, de dezenas de arquivos, funcionam bem. Pastas com centenas ou milhares de arquivos precisam primeiro de uma mudança nesse armazenamento.

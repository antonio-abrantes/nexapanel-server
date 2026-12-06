# NexaPanel Server

Servidor central do NexaPanel. A mesma aplicação Node.js serve a API, os WebSockets dos dispositivos e a administração web em React. Os dados e as configurações ficam em SQLite.

## O que você pode fazer

- Parear e administrar painéis ESP32 e agentes Windows.
- Montar páginas com widgets, publicar revisões e atribuir perfis aos painéis.
- Configurar webhooks, ações do Home Assistant e atalhos para a tela Automações.
- Vincular um computador às telas **Computador** e **Mídia** e definir a aparência do painel.
- Configurar relógio e clima e distribuir dados de fontes HTTP e métricas do agente.

## Projetos complementares

| Repositório | Função |
| --- | --- |
| [NexaPanel Firmware](https://github.com/antonio-abrantes/nexapanel-firmware) | Interface touch na placa ESP32-2432S028R, usada para exibir páginas e acionar comandos. |
| [NexaPanel Agent](https://github.com/antonio-abrantes/nexapanel-agent) | Aplicativo Windows opcional para métricas do computador e controles autorizados de mídia e volume. |

## Executar no host

Use **Node.js 24.20.0 ou superior**. A administração compilada fica em [web/dist](web/dist). Na raiz do repositório, gere um token para o primeiro administrador e inicie o servidor:

```powershell
$env:NEXAPANEL_SETUP_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
npm.cmd start
```

Abra `http://127.0.0.1:8787/` para cadastrar o primeiro administrador com o token. Consulte o valor da variável no terminal usado para gerar o token e remova-a da configuração após concluir o cadastro. No Linux, use `npm` como executável. A rota `/health` informa o estado do serviço.

Para recompilar a administração a partir de [web/src](web/src):

```powershell
npm.cmd ci
npm.cmd run web:build
```

## Configurar o acesso dos dispositivos

Defina as variáveis no ambiente ou em um arquivo `.env` na raiz. Na rede privada, abra `http://IP_DO_SERVIDOR:8787` para administrar o NexaPanel e informe a mesma URL no painel e no agente. Para usar HTTPS, configure o certificado e a chave e informe nos dispositivos uma URL que corresponda ao certificado.

| Variável | Uso |
| --- | --- |
| `NEXAPANEL_HOST` | IP no qual o servidor escuta. Padrão `0.0.0.0`, ou `127.0.0.1` com `NEXAPANEL_HTTP_LAN=0`. |
| `NEXAPANEL_HTTP_LAN` | `1` por padrão permite administração e dispositivos por HTTP em redes IPv4 privadas. `0` limita HTTP ao próprio servidor. |
| `NEXAPANEL_PORT` | Porta do servidor. Padrão `8787`. |
| `NEXAPANEL_TLS_CERT` e `NEXAPANEL_TLS_KEY` | Caminhos do certificado e da chave TLS. Configure os dois juntos. |
| `NEXAPANEL_SETUP_TOKEN` | Token temporário de 32 a 256 caracteres para criar o primeiro administrador. |
| `NEXAPANEL_DATA_DIR` | Diretório do banco e da chave de proteção. Padrão `.data`. |

Informe a URL do servidor no dispositivo e aprove a solicitação correspondente em **Pareamentos**. Para associar um PC a um painel, use **Painéis → detalhes do painel → Computador e Mídia**.

## Executar com Docker Compose

A imagem inclui o servidor e a administração compilada. Os workflows deste repositório publicam imagens para Linux AMD64 e ARM64 no GHCR a partir de tags Git.

1. Em `docker/`, copie [.env.example](docker/.env.example) para `.env` e preencha `NEXAPANEL_IMAGE` com uma tag publicada.
2. Configure `NEXAPANEL_TLS_DIR` com o diretório que contém `fullchain.pem` e `privkey.pem`. Os arquivos precisam ser legíveis pelo usuário do container (UID 1000).
3. Ajuste `NEXAPANEL_BIND_IP` para a interface que atende os dispositivos e defina o token de configuração se o banco for novo.
4. Na pasta `docker/`, execute:

```bash
docker compose pull
docker compose up -d --no-build
```

O [Compose](docker/compose.yaml) usa um volume para os dados. Preserve esse volume em atualizações.

## Backup

Na execução nativa, informe um diretório novo para o backup. Guarde os arquivos `nexapanel.sqlite` e `secrets.key` juntos, com acesso restrito.

```powershell
npm.cmd run backup -- .\backup-nexapanel
```

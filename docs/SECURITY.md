# Segurança e operação

## Autenticação (backend)
- JWT HS256 com `iss=voznota-api`, `aud=voznota-app`, `jti` único e expiração (sessão 7 dias; `get_jwt_token` 15 min).
  Tokens sem `jti`/`iss`/`aud` são recusados (tokens emitidos antes desta versão deixam de valer).
- Toda rota autenticada confere: assinatura, não revogado (tabela `revoked_tokens`, persistente) e usuário existente.
- `/logout` e `/delete_user_account` revogam o token atual. O WebSocket (`/api/v2/client`) usa a mesma verificação.
- `/delete_user_account` exige a senha atual no corpo (`{ "password": "..." }`).
- Senha: mínimo 8 caracteres, máximo 72 **bytes** (limite do bcrypt), diferente do e-mail.
- Compra Android: verificada no Google Play (`playBilling.ts`) antes de conceder o plano.

## Limites de taxa (`security.ts`)
| Alvo | Limite |
|---|---|
| Global por IP | 300/min |
| Login | 20 falhas/15 min por IP e 5 falhas/15 min por conta+IP (sucessos não contam) |
| Cadastro | 10/h por IP |
| `check_email`, `reset_password` | 20/15 min por IP |
| Usuário autenticado | 600/min |
| Entrada de bot (`action=start`) | 15/h por usuário |
| Upload de imagem | 20/10 min |
| Compartilhar / adicionar membros | 30/h |
| E-mails (confirmação, convite) | 5/h |
| Exportações | 60/10 min |
| WebSocket | 5 conexões e 30 mensagens/10 s por usuário |

Os contadores ficam em memória do processo. Com mais de uma réplica da API, troque por um store compartilhado
(ex.: Redis) ou o limite efetivo multiplica pelo número de réplicas. Atrás de proxy, defina `TRUST_PROXY`
(nº de proxies confiáveis), senão todos os clientes compartilham o IP do proxy.

## Bots
- O container do bot **não recebe `DATABASE_URL`**. Ele recebe `BOT_SESSION_TOKEN` (HMAC do `meeting_id` com
  `BOT_LAUNCHER_API_KEY`), que só autoriza áudio em `/bot-audio` e status em `/internal/session/:id/status` da própria reunião.
- Containers sobem com `CapDrop=ALL`, `no-new-privileges`, limite de PIDs e de memória.
- O lançador não publica porta no host; só o backend e os bots o alcançam pela rede docker `voznota`.
- O lançador monta `/var/run/docker.sock` (equivale a root no host): rode-o em host dedicado.

## Pendências conhecidas
- E-mails de redefinição de senha e confirmação ainda não são enviados (apenas log).
- `check_email` e o 409 do cadastro revelam se um e-mail existe (contrato espelhado do Otter); limitados por taxa.
- O token do WebSocket vai na query string (`?token=`), que proxies podem registrar em log.
- Planos gratuitos ainda recebem resumo e exportação (`/user/features` diz que são pagos); decisão de produto.

# MCP для операций Jetti

MCP работает в процессе Jetti API. Локальный адрес по умолчанию для пилота — `http://localhost:3000/mcp`. Один вызов записи относится к одному документу. Клиент разбирает текст, диктовку, фото, PDF или таблицу и передаёт значения полей и необязательные указатели на источник. Файлы остаются в клиенте. Табличные части передаются внутри полей и содержат до 200 строк на часть.

## Общий файл конфигурации

Задайте параметры в окружении сервера, локально в корневом `.env`. MCP включается, только когда в окружении задан `JETTI_MCP_SIGNING_KEY`; ключ нельзя хранить в коде. Остальные параметры по умолчанию берут значения продового `sm` (`https://sm.jetti-app.com/mcp`, callback `https://x100-jetti.web.app/auth-callback-v2`), окружение переопределяет каждый из них. Для MCP используйте Node.js 22.18 или новее.

| Переменная | Значение |
|---|---|
| `JETTI_MCP_URL` | Канонический адрес `/mcp`, например `http://localhost:3000/mcp` или внешний HTTPS-адрес за прокси |
| `JETTI_MCP_SIGNING_KEY` | Случайная строка не короче 32 символов. Подписывает токены MCP и регистрации клиентов. Смена ключа отключает все подключения |
| `JETTI_MCP_ENTRA_TENANT` | Tenant ID Microsoft Entra |
| `JETTI_MCP_LINK_CLIENT_ID` | Client ID существующей SPA-регистрации Jetti |
| `JETTI_MCP_LINK_REDIRECT_URI` | Зарегистрированный SPA callback Jetti, для локального пилота `http://localhost:4200/auth-callback-v2`. Его origin задаёт адрес страницы входа `/mcp-authorize` |

Параметры `JETTI_MCP_ENTRA_AUDIENCE`, `JETTI_MCP_ALLOWED_CLIENTS`, `JETTI_MCP_READ_SCOPE`, `JETTI_MCP_WRITE_SCOPE`, `JETTI_MCP_APPROVAL_CLIENT` и `JETTI_MCP_APPROVAL_SECRET` больше не используются.

## Авторизация

Jetti сам выступает OAuth-сервером для `/mcp`. Microsoft Entra только подтверждает личность через обычный вход в Jetti, поэтому отдельные регистрации и scopes в Entra не нужны.

1. MCP-клиент читает `/.well-known/oauth-protected-resource/mcp` и `/.well-known/oauth-authorization-server`, затем регистрируется через `/oauth/register`. Регистрация не хранится на сервере: `client_id` содержит подписанные метаданные клиента. Допускаются callback-адреса `claude.ai`, `claude.com`, `chatgpt.com`, `chat.openai.com` по HTTPS и loopback-адреса по HTTP.
2. `/oauth/authorize` проверяет клиента, callback, PKCE S256 и `resource`, затем отправляет браузер на `/mcp-authorize` клиента Jetti.
3. Клиент Jetti спрашивает согласие и выполняет вход Entra. Сервер проверяет ID-токен, сохраняет привязку Entra-пользователя к `Catalog.User` и возвращает браузер в MCP-клиент с одноразовым кодом.
4. `/oauth/token` выдаёт access token на час и refresh token на 30 дней. Права `documents.read` и `documents.write` задаются параметром `scope`, без него выдаются оба.
5. При каждом вызове Jetti проверяет привязку, активность учётной записи и текущие права. Чтобы отключить доступ к MCP, отключите пользователя в Jetti. Ожидающие входы и коды хранятся в памяти и пропадают после перезапуска API.

Если пилот публикуется через выделенный домен, через прокси нужно пропустить `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/oauth` и `/approval`. ChatGPT и claude.ai обращаются к MCP из облака, поэтому им нужен публичный HTTPS-адрес. Локальный адрес подходит для Claude Code.

## Запуск и проверка

1. Убедитесь, что к целевой БД применён [McpOperations.sql](../server/sql/McpOperations.sql). Пользователю БД сервера Jetti нужны SELECT и INSERT на `dbo.McpOperationIdentity`, а также SELECT, INSERT и UPDATE на `dbo.McpOperationAction`.
2. В корне Jetti выполните `npm ci`, затем `npm run test:mcp` и `npm start`.
3. Проверьте `GET /.well-known/oauth-protected-resource/mcp` по адресу Jetti. Поле `resource` должно совпасть с `JETTI_MCP_URL`. На запрос к `/mcp` без токена ожидается `401` с заголовком `WWW-Authenticate`.
4. Войдите в Jetti через клиент из `jetti-client-angular/develop` на `http://localhost:4200`, направленный на этот API. Вход использует `openid profile` и существующий Microsoft Graph `User.Read`. Jetti проверяет ID-токен с одноразовым `nonce`. После перезапуска API начните незавершённую попытку входа заново. Повторный вход сохраняет ту же привязку. Выход из интерфейса Jetti её не удаляет.
5. Подключите MCP, например в Claude Code: `claude mcp add --transport http jetti http://localhost:3000/mcp`, затем `/mcp` → Authenticate. Браузер откроет `http://localhost:4200/mcp-authorize`; подтвердите доступ и войдите той же учёткой. Вызовите `list_operations`, затем `search_operation_documents` и `get_operation_document`. Повторите проверку другой учёткой с отличающимися правами. Jetti проверяет действующие права при каждом вызове.

## Сценарий записи

- `get_operation_schema` показывает поля операции, `find_operation_references` помогает разрешить ссылки.
- `prepare_document_action` создаёт временный предпросмотр. Допускаются `create`, `update`, `post`, `unpost`, `mark_deleted` и `restore_deleted`. При создании укажите `operationId`, в остальных случаях — `documentId`.
- Способ подтверждения определяется риском. Ответ `prepare_document_action` содержит `confirmation`:
  - `chat` — создание документа и изменение непроведённого документа. Модель показывает предпросмотр, и пользователь подтверждает его в чате. Инструмент `apply_document_action` помечен как изменяющий, поэтому клиент дополнительно запрашивает разрешение на вызов.
  - `jetti` — проведение, снятие с проведения, изменение проведённого документа, установка и снятие пометки удаления. Ответ содержит `approvalUrl`. Пользователь открывает ссылку, входит в Jetti, сверяет предпросмотр, сформированный Jetti, и подтверждает его. Без этого `apply_document_action` отклоняется.
- Предпросмотр действует 15 минут. `apply_document_action` проверяет версию документа и права, затем выполняет запись. При сбое связи передайте тот же `actionId`.

Аудит и результат завершённого действия остаются в таблице для повторов. Для пилота периодически удаляйте истёкшие незавершённые планы, например через отдельную административную задачу по условию `completedAt IS NULL AND expiresAt < SYSUTCDATETIME()`. Проверяйте запись на тестовых данных.

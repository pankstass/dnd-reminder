# D&D Reminder & Reaction Roles Bot (Railway-Ready)

Единый Discord-бот на Node.js (`discord.js` v14), объединяющий:
- **Выдачу и снятие ролей по реакциям** в `#roles` (`▪️` → `‹ < ⟨ Visitor ⟩ > ›`, `▫️` → `‹ < ⟨ Spectator ⟩ > ›`).
- **Автоматические уведомления о сессиях** в `#notifications` по расписанию Discord Scheduled Events (утром в день игры, за 1 час до начала с защитой от дублей, и анонс следующей сессии в 23:59 с запасным расчётом +14 дней).
- **Slash-команды** (`/next`, `/today`, `/events`, `/ping`, `/time`, `/help`) с авторегистрацией при старте.

## Развёртывание на бесплатном тарифе Railway через GitHub

1. Очистите репозиторий `pankstass/dnd-reminder`, распакуйте архив и залейте все файлы из него в корень ветки `main`.
2. В [Discord Developer Portal](https://discord.com/developers/applications) во вкладке **Bot** убедитесь, что включён **Server Members Intent**.
3. Откройте [railway.com](https://railway.com) → **New Project → Deploy from GitHub repo** → выберите `pankstass/dnd-reminder`.
4. Во вкладке **Variables** добавьте переменные окружения:

| Переменная | Значение |
| :--- | :--- |
| `TOKEN` | Токен вашего бота из Developer Portal |
| `CLIENT_ID` | Application ID бота (General Information) |
| `GUILD_ID` | ID вашего Discord-сервера |
| `CHANNEL_ID` | ID канала `#notifications` |
| `ROLE_ID` | ID роли `‹ < ⟨ Visitor ⟩ > ›` (кого пинговать в уведомлениях) |
| `ROLE_MESSAGE_ID` | ID сообщения в `#roles` (из `reaction_roles_config.json`) |
| `VISITOR_ROLE_ID` | ID роли `‹ < ⟨ Visitor ⟩ > ›` |
| `SPECTATOR_ROLE_ID` | ID роли `‹ < ⟨ Spectator ⟩ > ›` |
| `EVENT_NAME_FILTER` | *(опционально)* Фильтр по части названия события; оставьте пустым, чтобы отслеживать все события сервера |
| `TIMEZONE` | `Europe/Moscow` (или ваш часовой пояс IANA) |
| `AUTO_DEPLOY_COMMANDS` | `true` (автоматически регистрирует slash-команды при старте) |

5. Railway автоматически соберёт проект по `railway.json` и запустит `npm start`. В логах появится `[Ready] Logged in as ...`, `[ReactionRoles] Watching message ...` и `[Cron] Jobs active`.

> **Важно:** после перехода на единого Node.js-бота на Railway отдельный `reaction_roles_bot.py` больше не нужен — весь функционал работает в одном процессе.

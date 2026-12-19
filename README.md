# carify-mp-server

Мультиплеерный сервер Carify Waker: релей комнат + арбитр столкновений машина-машина.

**Модель:** каждый клиент сидит только свою машину (полный софт-боди солвер в игре).
Сервер ничего не симулирует, кроме контакта кузовов: рассылает снапшоты (20 Гц)
и при касании шлёт **обоим владельцам одинаковый** `hit` (точка контакта, нормаль,
скорость сближения). Каждый применяет его к своему солверу существующими порогами урона.
Состояние — только в памяти, на диск не пишем: редеплой просто разрывает сессии.

## Протокол (WebSocket, JSON)

Подключение: `wss://<хост>/ws` (Infrlo: `<app>.infrlo.com`, Enzonic: выданный панелью адрес, Deplexo: `<app>.deplexo.com`)

Клиент → сервер:

| type | поля |
|---|---|
| `hello` | `name`, `chassis` |
| `snap` | `seq`, `c:[x,y]` центр, `v:[vx,vy]` скорость, `h:[fx,fy]` курс, `spd` (speed boost игрока), `inp:{thr,str,hb,sa}` ввод + угол руля, `wheels:[spin…]`, `pts:[dx,dy,…]` точки тела относительно центра, **первые 16 — кольцо по порядку**, `dmg:{broken,parts,damage,engine,glass,wrecked,ldead:[биты],loose:[биты]}` |
| `respawn` / `repair` | `data` — что угодно (позиция респавна и т.п.) |
| `ping` | `t` |

Сервер → клиент: `welcome {id, slot, spawn:{x,y,a}, players:[{id,name,chassis,slot,snap}]}`,
`join`, `leave`, `snap {id, snap}`, `hit {id, p:[x,y], n:[nx,ny], spd, ov:[vx,vy], other}` —
`n` уже повёрнута в сторону **этого** получателя, `pong`, `error {error:"room_full"}`.

## Деплой на Enzonic (панельный Node.js, free)

1. Создай сервер по ссылке: `https://panel.enzonic.com/create-server?plan=free&category=apps&egg=generic-nodejs`
   - **Тип:** Node.js (generic)
   - **Start file:** `index.js` (дефолт панели; он подключает `server.js`)
   - **Start command:** `npm start`
   - **Порт:** сервер читает `SERVER_PORT` (потом `PORT`, потом 3000) и слушает `0.0.0.0`
   - Если приватный репозиторий из панели не подтянется — загрузи ZIP/SFTP файлы репозитория.
2. После старта открой выданный адрес + `/health` — должен ответить `{"ok":true,…}`.
   WebSocket-путь: `/ws`.
3. **Keep online:** на бесплатном тарифе раз в 7 дней заходи в панель и жми Keep online, иначе сервер встанет (файлы не удалятся).

⚠️ У Enzonic в правилах free-типа: «мультиплеерные игры, кроме Minecraft, требуют платный план». Наш сервер — обычный Node.js WebSocket-процесс (не game-server шаблон), но учитывай риск.

## Деплой на Infrlo

1. Репозиторий запушен на GitHub (этот код).
2. dash.infrlo.com → **New application** → имя, например `carify-mp` (3–10 символов).
3. Подключить GitHub, выбрать репозиторий и ветку.
4. Build command: `npm install` · Run command: `npm start` (должны подставиться сами по `package.json`).
5. **Deploy**. Адрес приложения: `https://carify-mp.infrlo.com`, WS-путь `/ws`.
6. Проверка: открыть `https://carify-mp.infrlo.com/health` — должен ответить `{"ok":true,…}`.

Лимит комнаты: 6 игроков (free tier — 0.1 vCPU). Порт сервера: берётся из `SERVER_PORT`/`PORT`, по умолчанию 3000, хост `0.0.0.0`. На Infrlo порт задаётся платформой (5000).

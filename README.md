# carify-mp-server

Мультиплеерный сервер Carify Waker: релей комнат + арбитр столкновений машина-машина.

**Модель:** каждый клиент сидит только свою машину (полный софт-боди солвер в игре).
Сервер ничего не симулирует, кроме контакта кузовов: рассылает снапшоты (20 Гц)
и при касании шлёт **обоим владельцам одинаковый** `hit` (точка контакта, нормаль,
скорость сближения). Каждый применяет его к своему солверу существующими порогами урона.
Состояние — только в памяти, на диск не пишем: редеплой просто разрывает сессии.

## Протокол (WebSocket, JSON)

Подключение: `wss://<app>.infrlo.com/ws`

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

## Деплой на Infrlo

1. Репозиторий запушен на GitHub (этот код).
2. dash.infrlo.com → **New application** → имя, например `carify-mp` (3–10 символов).
3. Подключить GitHub, выбрать репозиторий и ветку.
4. Build command: `npm install` · Run command: `npm start` (должны подставиться сами по `package.json`).
5. **Deploy**. Адрес приложения: `https://carify-mp.infrlo.com`, WS-путь `/ws`.
6. Проверка: открыть `https://carify-mp.infrlo.com/health` — должен ответить `{"ok":true,…}`.

Лимит комнаты: 6 игроков (free tier — 0.1 vCPU). Порт сервера: `5000`, хост `0.0.0.0`
(переопределяется через `PORT`).

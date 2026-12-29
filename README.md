# pm2-webui
PM2 program that allows remote pm2 management , with status , and webui 

It lists the processes PM2 runs on this computer, shows their CPU, memory, restarts and state, and starts, stops and restarts them. It listens on port 3333. Set `PM2_WEBUI_PORT` to use another port.

Needs Node.js 18 or later.

## Who can connect

There is no login. Access depends on the address the request comes from.

- **No whitelist set:** only this computer can connect, at `http://localhost:3333` or `http://127.0.0.1:3333`.
- **Whitelist set:** only the listed addresses can connect. Include `127.0.0.1` to keep access from this computer.

```bash
pm2 set pm2-webui:IP_WHITELIST "127.0.0.1,192.168.1.10"
```

Addresses must match exactly; ranges are not supported. The setting applies when the app runs as the PM2 module `pm2-webui`.

`X-Forwarded-For` is ignored. Behind a reverse proxy, every visitor has the proxy's address, so the proxy must decide who gets in.

```mermaid
flowchart TD
    A[Request] --> B{IP_WHITELIST set?}
    B -- no --> C{From this computer,<br/>to localhost or 127.0.0.1?}
    B -- yes --> D{Address in the list?}
    C -- no --> X[403 Access Denied]
    D -- no --> X
    C -- yes --> E{Start, stop or restart?}
    D -- yes --> E
    E -- no --> L[Page or status]
    E -- yes --> F{POST with the<br/>X-PM2-WebUI header?}
    F -- not POST --> M[405]
    F -- no header --> X2[403]
    F -- yes --> G{Exact name of a<br/>process PM2 has?}
    G -- no --> N[404]
    G -- yes --> H[PM2 acts on that process]
```

## HTTP API

| Request | Answer |
|---|---|
| `GET /` | The web page |
| `GET /states` | All processes, as JSON |
| `GET /state/<name>` | The state of one process, such as `online`, or 404 |
| `POST /manage/<name>/start`, `/stop` or `/restart` | A confirmation, or 404 if PM2 has no process with that name |

`POST` requests need the header `X-PM2-WebUI`, with any value. It stops other websites from sending them through your browser.

```bash
curl -X POST -H 'X-PM2-WebUI: 1' http://localhost:3333/manage/my-app/restart
```

`<name>` is the exact name of a process PM2 already has. File paths, ids, patterns and `all` are refused.

Requests to PM2 run one at a time. One that takes longer than 30 seconds is answered with an error, although PM2 may still finish it.

## Tests

```bash
npm install
npm test
```

The tests start their own PM2 with a temporary home, so your processes are not touched.

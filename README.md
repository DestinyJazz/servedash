# Servedash 🚀

[![GitHub release](https://img.shields.io/github/v/release/DestinyJazz/servedash)](https://github.com/DestinyJazz/servedash/releases)
[![GHCR](https://img.shields.io/badge/ghcr.io-servedash-blue?logo=github)](https://github.com/DestinyJazz/servedash/pkgs/container/servedash)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://github.com/DestinyJazz/servedash/blob/main/LICENSE)

<a href="https://www.buymeacoffee.com/djlch" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" style="height: 60px !important;width: 217px !important;" ></a>

I built this because Portainer felt like too much when all I wanted was to see what's running. It's a small dashboard for checking on your containers, without a full management suite.

It finds all your containers, shows CPU and RAM usage, lets you read the logs, and opens each service, all from one page.

![Servedash](assets/screenshot.png)

## Features

- Scans all Docker containers automatically (running and stopped)
- CPU & RAM usage per container, with color-coded bars (green / yellow / red by load)
- Log viewer with filter: follow new lines as they come in, or download the whole log
![Servedash](assets/log.png)
- Start / Stop / Restart / Pause / Unpause from a per-container Actions menu
- Click to open any service. If it has more than one port, you pick one from a menu
![Servedash](assets/port.png)
- Status filter (Running, Stopped, Paused, Unhealthy) with live counts
- Detects unhealthy containers (running but failing their healthcheck) and crash loops: a container Docker keeps restarting shows as Restarting, with how many times it has been restarted
- Drag cards to reorder, or sort by name, uptime, or available updates
- Image update detection: flags containers when a newer image is available (Docker Hub, GHCR, lscr.io) and can pull and recreate them in one click (see [Image updates](#image-updates))
![Servedash](assets/update.png)
- Built-in web terminal to open a shell inside any running container, no SSH needed
![Servedash](assets/terminal.png)
- Grid and list view, optionally grouped by compose project (see [Groups and hidden containers](#groups-and-hidden-containers))
- Topology map: compose projects grouped together, networks, depends_on and published ports, with live status and traffic (see [Topology map](#topology-map))
- Optional password and read-only mode (see [Password and read-only mode](#password-and-read-only-mode))
- Dark / light mode

## Getting Started

```bash
git clone https://github.com/DestinyJazz/servedash.git
cd servedash
docker compose up -d
```

Then open `http://your-server-ip:3000`

That's it. No config file needed.

Images are available for `linux/amd64` and `linux/arm64` (Raspberry Pi 4/5, ARM servers). Docker pulls the right one for your machine.

## Portainer

1. Stacks → Add stack
2. Paste `docker-compose.yml`
3. Deploy

## Custom URL for a container

If auto-detection picks the wrong port, add a label:

```yaml
labels:
  - "servedash.url=https://myapp.example.com"
```

Servedash also reads `homepage.href` if you already use it, so existing Homepage labels work without changes. The older `dashboard.url` label is still supported too.

The value has to be a full `http://` or `https://` URL. Anything else is ignored and Servedash falls back to the published port.

## Topology map

![Topology map](assets/map.gif)

Click the map icon next to the grid and list buttons. Each compose project's containers sit together inside a faint dashed outline, networks are the small diamonds that connect them, `depends_on` shows as dashed arrows, and containers with published ports hang off the globe on the left.

The map moves with your containers:

- Running containers breathe, faster when they use more CPU. The ring around a node is its CPU, and its size follows memory use.
- Unhealthy containers glow and shake, a container stuck in a restart loop gets a spinning ring, and stopped ones turn grey and sink a little.
- Dots running along a network line show that container's traffic (blue going out, green coming in). Docker only reports traffic per container, so the dots show how busy a container is, not which container it is talking to.

Drag a node to move it (it stays where you drop it, double-click to let it go), scroll to zoom, drag the background to pan. Hover a node to highlight what it's connected to, click it for Open / Logs / Term / Actions. Click a project's name to fold the whole project into one node. Search and filters fade out the containers that don't match. The layout is saved in your browser.

If your system asks for reduced motion, the map is drawn without the animations.

## Groups and hidden containers

![Containers grouped by compose project](assets/groups.png)

Click the stack icon next to the grid and list buttons to group containers by compose project. Each group shows how many containers it has and how many are running, stopped or unhealthy, and you can fold it away. Containers that weren't started by compose go in a "Standalone" group at the end. Drag to reorder works inside a group.

To keep a container off the dashboard (a database or worker you never open, for example), add a label:

```yaml
labels:
  - "servedash.hide=true"
```

Hidden containers still count in the Running / Stopped / Unhealthy totals, and a "2 hidden" button appears in the toolbar. Click it to show them. The button turns yellow if a hidden container is stopped or unhealthy, so a problem can't hide. This matters because an image can set the label itself.

## Image updates

Servedash can check whether a newer image is available for your containers. When one is, the card shows an "Update" badge.

- Click the cloud icon in the header to check on demand
- Or set `UPDATE_CHECK_INTERVAL` to check automatically
- Only public images on Docker Hub, GHCR, and lscr.io are checked. Private and other registries show as unsupported.

Clicking the "Update" badge pulls the new image and recreates the container with its current configuration (ports, volumes, env, networks). Before it changes anything, Servedash checks how risky the update is:

- **Safe** (not managed by docker-compose or a Portainer stack, no custom network setup, no legacy container linking). One click, no extra confirmation.
![Servedash](assets/update-safe.png)
- **Risky** (compose-managed, Portainer-managed, or has custom networking): Servedash tells you why, and you have to tick "I understand the risk, update anyway" first. If compose or Portainer manages the container, recreating it here means it no longer matches your compose file or stack, so the next `docker compose up -d` or Portainer redeploy might not do what you expect.
![Servedash](assets/update-warning.png)

If something fails halfway through, Servedash puts the original container back.

Two cases don't get a one-click update:

- **Pinned versions** (e.g. `myapp:1.2.1`): Servedash looks for a higher version in the registry and shows it on the badge (`↑ 1.3.0`). It won't change a pinned version for you, because a newer version can have breaking changes. Click the badge to see which tag to switch to.
- **Servedash itself**: an update has to stop the old container, and Servedash runs inside that container, so it would shut itself down halfway. When a new version is out, the version next to the logo turns orange. Click the badge on Servedash's card to get the command to run on the host (e.g. `docker compose pull && docker compose up -d`).

## Configuration

All optional, set via environment variables in `docker-compose.yml`:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port Servedash listens on |
| `REFRESH_INTERVAL` | `0` | Auto-refresh container status, in seconds. 0 = off |
| `UPDATE_CHECK_INTERVAL` | `0` | Auto-check for image updates, in minutes. 0 = manual only |
| `SERVEDASH_PASSWORD` | (none) | Require this password to use Servedash. See below |
| `SERVEDASH_PASSWORD_FILE` | (none) | Read the password from a file instead (e.g. a Docker secret) |
| `READ_ONLY` | `false` | `true` turns off start/stop, the terminal and image updates |
| `HIDE_PASSWORD_WARNING` | `false` | `true` hides the "No password" badge when you run without a password on purpose |
| `DOCKER_HOST` | (none) | Talk to Docker here instead of the mounted socket, e.g. `tcp://socket-proxy:2375`. See [Read-only with a socket proxy](#read-only-with-a-socket-proxy) |

To keep your drag order across restarts, mount a volume at `/app-data`:

```yaml
volumes:
  - servedash-data:/app-data
```

## Password and read-only mode

A password is optional. Without one, Servedash works as before, but anyone who can reach the Servedash port can open a terminal in your containers, which is the same as root on the host. The page shows a yellow "No password" badge to remind you. If you run without a password on purpose, set `HIDE_PASSWORD_WARNING=true` to hide it. Only do that when nothing else can reach the port. A login on your reverse proxy doesn't cover other containers on the same Docker network: they connect to `servedash:3000` directly and never pass through the proxy. **If Servedash shares a network with other containers (for example your reverse proxy's network), set a password.**

Set a password in `docker-compose.yml`:

```yaml
environment:
  - SERVEDASH_PASSWORD=choose-a-long-password
```

Servedash then asks for it before showing anything, and the API and terminal need a login too. You stay logged in for 30 days, or until Servedash restarts. After 10 wrong passwords from one address, logins are blocked for 15 minutes.

To keep the password out of the compose file, use `SERVEDASH_PASSWORD_FILE=/run/secrets/servedash_password` with a Docker secret. If that file can't be read, Servedash refuses to start rather than run without a password.

If you only want to watch your containers, add `READ_ONLY=true`. Start, stop, restart, the terminal and one-click updates are then turned off in the backend, not just hidden in the page. It works with or without a password.

Behind a reverse proxy, the login limit counts the proxy as one address, so it applies to everyone at once.

### Read-only with a socket proxy

`READ_ONLY=true` is enforced by Servedash's own code. If someone ever found a way to run code inside Servedash, they would have the Docker socket and could skip that check. To block changes outside Servedash too, give it a socket proxy that refuses write requests, instead of the socket:

```yaml
services:
  socket-proxy:
    image: ghcr.io/tecnativa/docker-socket-proxy:v0.5.0
    restart: unless-stopped
    environment:
      - CONTAINERS=1   # list, inspect, stats, logs
      - IMAGES=1       # image update checks
      - INFO=1         # host info
      # POST stays off: no creating, starting, stopping or exec
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks:
      - docker-api

  servedash:
    image: ghcr.io/destinyjazz/servedash:latest
    restart: unless-stopped
    depends_on:
      - socket-proxy
    ports:
      - "3000:3000"
    environment:
      - DOCKER_HOST=tcp://socket-proxy:2375
      - READ_ONLY=true
      - SERVEDASH_PASSWORD=choose-a-long-password
    volumes:
      - servedash-data:/app-data
    networks:
      - docker-api
      - default

networks:
  docker-api:
    internal: true

volumes:
  servedash-data:
```

- This limits the damage, but it isn't a full read-only guarantee. The proxy refuses requests to create, start, stop, restart or remove containers, and to run `exec`. It decides by request type, though, and some of Docker's GET requests do more than show status. Someone who takes over Servedash can still read other containers' environment variables (including any passwords in them), copy files out of other containers, and open Docker's attach connection, which can carry input to a container. So keep the password, and still don't expose Servedash to the internet.
- This only makes sense together with `READ_ONLY=true`. Start/stop, the terminal and one-click updates need write access, and anything allowed to create containers can create one that mounts the host's root folder. A proxy that allows that protects nothing, so if you want those features, mount the socket as usual.
- Keep the proxy on its own `internal` network like above. It has no password: anything that can reach port 2375 can use it.
- Live logs of a container that prints nothing for 10 minutes stop there (the proxy's idle timeout). Click Follow again.

## Change the port

```bash
PORT=8080 docker compose up -d
```

## Local development

```bash
docker compose -f docker-compose.dev.yml up -d --build
```

## Security

Servedash mounts the Docker socket read-write. The built-in terminal (`docker exec`) and one-click image updates (pull/stop/create/remove) need it, and that access is the same as root on the host. Don't expose Servedash to the internet. Keep it on your local network, set a password (see above), or put it behind a reverse proxy with authentication. To limit what Servedash itself can do, see [Read-only with a socket proxy](#read-only-with-a-socket-proxy).

Ports that Docker publishes skip the rules you add with UFW or iptables, so `"3000:3000"` can be reached from every network the host is on, whatever UFW says. To limit it, bind one address: `"127.0.0.1:3000:3000"` if only a reverse proxy running on the host itself needs it, or your VPN address (for example a Tailscale IP). A reverse proxy running in a container doesn't need a published port at all (but see the note on shared networks above).

Servedash only connects out to check for image updates, and only to `auth.docker.io`, `registry-1.docker.io`, `ghcr.io` and `lscr.io` over HTTPS. If you filter outgoing traffic, allow those four. With `UPDATE_CHECK_INTERVAL=0` and no click on the check button, it doesn't connect out at all. One-click updates pull images through the Docker daemon on the host, not through Servedash.

Since 1.3.3, Servedash only accepts actions and terminal connections from its own page. A website open in another tab can't stop your containers or open a shell through Servedash. Labels are treated as untrusted too, because an image can set them in its Dockerfile, so a label can't put scripts into the page.

---

# Servedash 🚀

[![GitHub release](https://img.shields.io/github/v/release/DestinyJazz/servedash)](https://github.com/DestinyJazz/servedash/releases)
[![GHCR](https://img.shields.io/badge/ghcr.io-servedash-blue?logo=github)](https://github.com/DestinyJazz/servedash/pkgs/container/servedash)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://github.com/DestinyJazz/servedash/blob/main/LICENSE)

<a href="https://www.buymeacoffee.com/djlch" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" style="height: 60px !important;width: 217px !important;" ></a>

我只是想看看有哪些服务在跑，用 Portainer 觉得太重，所以自己做了这个。适合只想看状态、用不到完整管理功能的人。

自动扫描所有 container，显示 CPU/RAM，可以看 logs，也能直接打开各个服务，都在同一个页面里。

![Servedash](assets/screenshot.png)

## 功能

- 自动扫描所有 Docker container（包括已停止的）
- 每个 container 的 CPU 和内存使用率，使用条按负载变色（绿 / 黄 / 红）
- log 查看器，支持过滤：可以实时跟随新的输出，也可以下载完整的 log
![Servedash](assets/log.png)
- 通过每个容器的 Actions 菜单进行 启动 / 停止 / 重启 / 暂停 / 恢复
- 点击直接打开服务，有多个 port 时会显示选择菜单
![Servedash](assets/port.png)
- 状态筛选（Running、Stopped、Paused、Unhealthy），带实时计数
- 检测不健康容器（在运行但健康检查失败）和崩溃循环：被 Docker 不断重启的容器显示为 Restarting，并显示被重启了几次
- 拖拽卡片排序，或按名称、运行时间、有无更新排序
- 镜像更新检测：有新版镜像时在卡片上标记（Docker Hub、GHCR、lscr.io），支持一键 pull + 重建（见「镜像更新」）
![Servedash](assets/update.png)
- 内置网页终端：直接在浏览器里打开任意运行中容器的交互式 shell，不需要 SSH
![Servedash](assets/terminal.png)
- 支持 Grid 和 List 两种视图，可以按 compose 项目分组（见「分组和隐藏容器」）
- 拓扑图：按 compose 项目分组，显示 network、depends_on 和对外端口，状态和流量都是实时的（见「拓扑图」）
- 可选的密码和只读模式（见「密码和只读模式」）
- 深色 / 浅色主题切换

## 开始使用

```bash
git clone https://github.com/DestinyJazz/servedash.git
cd servedash
docker compose up -d
```

打开 `http://你的服务器IP:3000`

不需要任何配置文件。

镜像同时提供 `linux/amd64` 和 `linux/arm64`（树莓派 4/5、ARM 服务器），Docker 会自动拉取对应架构的版本。

## Portainer 部署

1. Stacks → Add stack
2. 粘贴 `docker-compose.yml` 内容
3. Deploy

## 自定义服务 URL

如果自动检测的 port 不对，加一个 label：

```yaml
labels:
  - "servedash.url=https://myapp.example.com"
```

如果你已经在用 `homepage.href`，Servedash 也会读取，现有的 Homepage label 不用改动就能用。旧的 `dashboard.url` label 同样仍然支持。

值必须是完整的 `http://` 或 `https://` 网址。其他格式会被忽略，Servedash 会改用发布的端口。

## 拓扑图

![拓扑图](assets/map.gif)

点 grid、list 按钮旁边的拓扑图标。每个 compose 项目的容器聚在一起，外面有一圈淡淡的虚线；network 是连接它们的小菱形；`depends_on` 是虚线箭头；有对外端口的容器连到左边的地球。

图会跟着容器一起动：

- 运行中的容器会"呼吸"，CPU 越高呼吸越快。节点外圈是 CPU，大小跟着内存用量。
- 不健康的容器会发光、抖动；卡在重启循环的容器有一圈旋转的虚线；停止的容器变灰、往下沉一点。
- network 线上流动的点是这个容器的流量（蓝色出去、绿色进来）。Docker 只提供每个容器的总流量，所以这些点表示容器有多忙，不是它在和哪个容器通信。

拖动节点可以移动它（放下后会固定，双击解除），滚轮缩放，拖背景平移。鼠标移到节点上会高亮和它相连的东西，点击可以 Open / Logs / Term / Actions。点项目名可以把整个项目收成一个节点。搜索和筛选会让不符合的容器变淡。布局会存在浏览器里。

如果系统设定了"减少动态效果"，拓扑图会不带动画显示。

## 分组和隐藏容器

![按 compose 项目分组](assets/groups.png)

点 grid、list 按钮旁边的叠层图标，容器会按 compose 项目分组。每组显示容器数量，以及有几个在运行、停止或不健康，也可以折叠起来。不是用 compose 启动的容器放在最后的 "Standalone" 组。分组时拖拽排序只在组内有效。

不想在 dashboard 上看到某个容器（例如从来不会打开的数据库或 worker），加一个 label：

```yaml
labels:
  - "servedash.hide=true"
```

隐藏的容器照样算进 Running / Stopped / Unhealthy 的数字，工具栏会出现 "2 hidden" 按钮，点一下就会显示。如果隐藏的容器停止了或不健康，这个按钮会变黄，问题不会被藏起来。这一点很重要，因为镜像自己也可以设置这个 label。

## 镜像更新

Servedash 可以检查容器是否有新版镜像。有的话，卡片上会显示「Update」标记。

- 点击 header 的云图标手动检查
- 或设置 `UPDATE_CHECK_INTERVAL` 自动检查
- 只检查 Docker Hub、GHCR、lscr.io 上的公开镜像。私有和其他 registry 显示为不支持。

点击「Update」标记会 pull 新镜像，并用当前容器的配置（端口、volume、环境变量、网络）重建容器。在改动任何东西之前，Servedash 会先做风险分类：

- **安全**（不是 docker-compose 或 Portainer stack 管理的、没有自定义网络配置、没有用旧式容器 link）。一键完成，不需要额外确认。
![Servedash](assets/update-safe.png)
- **有风险**（compose 管理、Portainer 管理，或有自定义网络配置）：Servedash 会说明原因，你要先勾选「我理解风险，仍然更新」才能继续。如果容器是 compose 或 Portainer 管理的，在这里重建之后，它就跟你的 compose 文件或 stack 对不上了，下次 `docker compose up -d` 或 Portainer redeploy 的结果可能跟你预想的不一样。
![Servedash](assets/update-warning.png)

如果重建到一半失败了，Servedash 会把原来的容器恢复回来。

有两种情况不能一键更新：

- **固定版本号**（例如 `myapp:1.2.1`）：Servedash 会去 registry 查有没有更高的版本，并显示在标记上（`↑ 1.3.0`），但不会替你改固定的版本号，因为新版本可能有不兼容的改动。点击标记会告诉你该换成哪个 tag。
- **Servedash 自己**：更新需要先停掉旧容器，而 Servedash 就运行在这个容器里，做到一半就会把自己停掉。有新版本时，logo 旁边的版本号会变成橙色，点击 Servedash 卡片上的标记会显示在宿主机上要执行的命令（例如 `docker compose pull && docker compose up -d`）。

## 配置项

均为可选，通过 `docker-compose.yml` 里的环境变量设置：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | Servedash 监听的端口 |
| `REFRESH_INTERVAL` | `0` | 容器状态自动刷新，单位秒。0 = 关闭 |
| `UPDATE_CHECK_INTERVAL` | `0` | 自动检查镜像更新，单位分钟。0 = 只手动 |
| `SERVEDASH_PASSWORD` | （无） | 使用 Servedash 需要输入这个密码，见下面 |
| `SERVEDASH_PASSWORD_FILE` | （无） | 从文件读取密码（例如 Docker secret） |
| `READ_ONLY` | `false` | `true` 会关掉启动/停止、终端和镜像更新 |
| `HIDE_PASSWORD_WARNING` | `false` | `true` 会隐藏 "No password" 标记，适合刻意不设密码的情况 |
| `DOCKER_HOST` | （无） | 改连这个地址，而不是挂载进来的 socket，例如 `tcp://socket-proxy:2375`。见「只读模式加 socket proxy」 |

要让拖拽顺序在重启后保留，挂载一个卷到 `/app-data`：

```yaml
volumes:
  - servedash-data:/app-data
```

## 密码和只读模式

密码是可选的。不设密码时，Servedash 和以前一样能用，但任何能连到 Servedash 端口的人都能打开容器的终端，等于拿到宿主机的 root。页面上会显示黄色的 "No password" 标记提醒你。如果你是刻意不设密码，可以设 `HIDE_PASSWORD_WARNING=true` 把它隐藏。但只有在没有其他东西连得到这个端口时才这样做。反向代理上的登录管不到同一个 Docker 网络里的其他容器：它们直接连 `servedash:3000`，根本不经过代理。**如果 Servedash 和其他容器共用网络（例如反向代理的网络），一定要设密码。**

在 `docker-compose.yml` 里设置密码：

```yaml
environment:
  - SERVEDASH_PASSWORD=设一个够长的密码
```

设了之后，Servedash 会先要求登录才显示内容，API 和终端也都需要登录。登录状态保持 30 天，Servedash 重启后要重新登录。同一个地址输错 10 次密码，会被挡 15 分钟。

不想把密码写在 compose 文件里，可以用 Docker secret 加上 `SERVEDASH_PASSWORD_FILE=/run/secrets/servedash_password`。如果读不到这个文件，Servedash 会直接拒绝启动，不会在没有密码的情况下运行。

如果只想看容器状态，加上 `READ_ONLY=true`。启动、停止、重启、终端和一键更新都会在后端关掉，不只是在页面上隐藏按钮。有没有设密码都可以用。

放在反向代理后面时，登录次数限制会把代理当成同一个地址，也就是对所有人一起计算。

### 只读模式加 socket proxy

`READ_ONLY=true` 是由 Servedash 自己的代码执行的。万一有人找到办法在 Servedash 里执行代码，他手上就有 Docker socket，可以绕过这个检查。要在 Servedash 以外也挡住改动，就不要把 socket 直接交给它，改成给它一个会拒绝写入请求的 socket proxy：

```yaml
services:
  socket-proxy:
    image: ghcr.io/tecnativa/docker-socket-proxy:v0.5.0
    restart: unless-stopped
    environment:
      - CONTAINERS=1   # list, inspect, stats, logs
      - IMAGES=1       # image update checks
      - INFO=1         # host info
      # POST stays off: no creating, starting, stopping or exec
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks:
      - docker-api

  servedash:
    image: ghcr.io/destinyjazz/servedash:latest
    restart: unless-stopped
    depends_on:
      - socket-proxy
    ports:
      - "3000:3000"
    environment:
      - DOCKER_HOST=tcp://socket-proxy:2375
      - READ_ONLY=true
      - SERVEDASH_PASSWORD=设一个够长的密码
    volumes:
      - servedash-data:/app-data
    networks:
      - docker-api
      - default

networks:
  docker-api:
    internal: true

volumes:
  servedash-data:
```

- 这样可以减少损害，但不保证完全只读。proxy 会拒绝创建、启动、停止、重启、删除容器和 `exec` 的请求。不过它是按请求类型来判断的，而 Docker 有些 GET 请求不只是查看状态。攻击者如果控制了 Servedash，还是可以读到其他容器的环境变量（包括里面的密码）、把其他容器里的文件复制出来，也可以打开 Docker 的 attach 连接，而这种连接可以向容器传送输入。所以还是要设密码，也不要把 Servedash 暴露在公网上。
- 这只有和 `READ_ONLY=true` 一起用才有意义。启动/停止、终端和一键更新都需要写入权限，而能创建容器，就能创建一个挂载宿主机根目录的容器。允许这些操作的 proxy 什么也保护不了，所以想用这些功能，就照平常一样挂载 socket。
- 像上面一样，把 proxy 放在它自己的 `internal` 网络里。它没有密码，任何连得到 2375 端口的东西都能用它。
- 跟随一个 10 分钟都没有输出的容器时，live logs 会在那时停止（proxy 的闲置超时），再点一次 Follow 就好。

## 修改端口

```bash
PORT=8080 docker compose up -d
```

## 本地开发

```bash
docker compose -f docker-compose.dev.yml up -d --build
```

## 安全说明

Servedash 以读写方式挂载 Docker socket。内置终端（`docker exec`）和一键镜像更新（pull/stop/create/remove）都需要这个权限，而它等同于宿主机的 root 权限。不要把 Servedash 暴露在公网上，放在内网里、设置密码（见上面），或者放在带认证的反向代理后面。想限制 Servedash 自己能做的事，见「只读模式加 socket proxy」。

Docker 发布的端口会绕过你用 UFW 或 iptables 加的规则，所以不管 UFW 怎么设，`"3000:3000"` 在宿主机所在的每个网络都连得到。要限制的话，绑定一个地址：只有宿主机上的反向代理需要连时用 `"127.0.0.1:3000:3000"`，或者用你的 VPN 地址（例如 Tailscale IP）。在容器里跑的反向代理根本不需要发布端口（但请看上面关于共用网络的说明）。

Servedash 只有在检查镜像更新时才会往外连，而且只连 `auth.docker.io`、`registry-1.docker.io`、`ghcr.io`、`lscr.io` 这四个，全部走 HTTPS。如果你有管控出网流量，放行这四个就好。`UPDATE_CHECK_INTERVAL=0` 而且不按检查按钮时，它完全不会往外连。一键更新拉镜像是由宿主机上的 Docker daemon 去拉，不是 Servedash。

从 1.3.3 起，Servedash 只接受来自它自己页面的操作和终端连接。在其他分页打开的网站，没办法通过 Servedash 停掉你的容器或打开 shell。label 也一律视为不可信，因为镜像可以在 Dockerfile 里设置 label，所以 label 没办法把脚本放进页面。

## License

MIT

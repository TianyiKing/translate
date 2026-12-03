# Premium Translator

本文件是项目的开发与 AI 协作说明。`AGENTS.md` 是指向 `./CLAUDE.md` 的软链接，只维护本文件，保留软链接。

Chrome MV3 扩展，将英文翻译为简体中文，并朗读英文原文。翻译固定使用本机 mlx_gateway 上的 Hy-MT3，朗读可选择同一服务上的 Kokoro 或 Google。扩展使用原生 JS、CSS 和 HTML，无构建步骤和运行时第三方依赖。

## 本地服务与使用

1. 在本机启动统一网关并查看完整模型列表。默认地址为 `http://127.0.0.1:12345/v1`。

   ```sh
   ~/Documents/dev/ai/models/mlx_gateway/nohup_start_mlx_gateway.sh
   ~/Documents/dev/ai/models/mlx_gateway/list_models.sh all
   ```

2. 确认列表或 `GET /v1/models` 包含翻译模型 `Hy-MT3-30B-A3B-MLX-BF16` 和朗读模型 `mlx-community/Kokoro-82M-bf16`。网关启动时按 `config.toml` 发现本地模型，首次请求时按需加载。
3. 在 `chrome://extensions` 开启开发者模式，加载本仓库根目录。更新后重新加载扩展并刷新已打开的目标网页。
4. 在弹窗中选择朗读来源。选择 Kokoro 后可直接选择音色，默认 `af_heart`。点击 **Edit mlx_gateway Settings** 可修改两个本地模型共享的端口（1–65535）和翻译超时，点 **Save mlx_gateway Settings** 后，新请求使用保存的值。

## 网页快捷键与排障

在扩展面板开启 **Enable Shortcuts (Opt+A/S)**，回到网页并选中英文。在 Mac 上，`⌥A` 显示翻译结果，`⌥S` 使用面板选定的来源朗读原文。快捷键开关独立于 **Selection Mode**，后者控制选中文字后出现的两个按钮。

在面板输入单词后点击 **Translate**，或在网页选中单词后点击划词翻译按钮、按 `⌥A`，即可查词。扩展要求 Hy-MT3 分行列出最多三个常见义项，每项注明词性、中文释义和简短用法，再附一个英文例句和中文译文。选中 `bank` 可查看“银行”和“河岸”等含义。

查词时会忽略首尾空白，支持单字母词（`a`、`I`）、带重音的拉丁字母（`café`）及词内的撇号和连字符（`don’t`、`well-known`）。选中 `river bank` 或连同标点选中 `Stop!` 时会得到普通译文。整页翻译对单词标题和按钮也使用简短译文。

**面板正常、网页翻译显示 `Translation Failed` 或朗读无声时**，如果刚在 `chrome://extensions` 重新加载了扩展，请在原网页按 `⌘R`，再选中单词重试。重新加载扩展会使旧标签页中的内容脚本与后台断开，网页控制台可能显示 `Extension context invalidated.`。每个此前打开且要使用快捷键的标签页都需要刷新一次。

## 调用约定

本地服务地址为 `http://127.0.0.1:<port>`。翻译文本始终发往本机。仅在选择 Google 朗读时，所朗读的原文会发往 Google。所有 HTTP 调用由 `background.js` 执行。

| 用途 | 接口 | 请求与响应 |
| --- | --- | --- |
| Hy-MT3 翻译 | `POST /v1/chat/completions` | 单条 `user` 消息按查词或翻译选择提示词。非流式读取 `choices[0].message.content`，以 `finish_reason=stop` 确认完成。 |
| Kokoro 朗读 | `POST /v1/audio/speech` | `model` 使用完整 Kokoro 模型 ID，`input` 为英文原文，`voice` 为所选音色。美式音色传 `lang_code=a`，英式传 `lang_code=b`，以 `response_format=wav` 请求 24 kHz 单声道音频。 |
| Google 朗读 | `GET https://translate.google.com/translate_tts` | `q` 为原文，`tl=en`，`client=tw-ob`。读取二进制音频。 |

Hy-MT3 使用 `temperature=0`，扩展将 `max_tokens` 设为 4096 以支持较长段落。两个接口的参考请求分别见 [Hy-MT3 测试](../../models/model_tests/Hy-MT3-30B-A3B-MLX-BF16/test_server.py) 和 [Kokoro 测试](../../models/model_tests/Kokoro-82M-bf16/test_server.py)。

翻译默认每次请求 32 秒，可设置为 1–120 秒。Kokoro 超时为 30 秒，Google 朗读为 5 秒。本地请求的超时覆盖加载、排队、推理与完整正文接收。请求等待期间每 20 秒调用一次 `chrome.runtime.getPlatformInfo()` 保持后台 worker 活跃。超时会中止客户端 HTTP 等待，服务端可能继续计算。

## 运行上下文与设置

- `translator.js` 供后台、弹窗和页面共用，维护设置默认值与校验、单词识别和前台错误提示。`translateText()` 发送 `{action: 'TRANSLATE_TEXT', text, mode}`。面板、划词和快捷键默认传 `auto`，后台根据文本选择提示词。整页翻译传 `page`，始终使用普通翻译提示词。
- `background.js` 处理 `TRANSLATE_TEXT` 和 `SPEAK_TEXT`。翻译成功返回 `{translation}`。失败时 `translation` 为 `ERROR:TIMEOUT`、`ERROR:MLX_CONNREFUSED`、`ERROR:INCOMPLETE`（达到输出上限）或 `ERROR:FAILED`。失败直接显示给用户。朗读失败返回 `{success: false, error}`。
- `offscreen.js` 在以 `AUDIO_PLAYBACK` 创建的 offscreen document 中播放音频 data URL，可避开宿主页面的 CSP 限制。后台通过共享的 Promise 防止并发创建文档。
- `popup.js` 负责手动翻译、朗读、最近一次输入和输出，以及各模式开关。`chrome.storage.local` 存储 `mlxGatewayPort`、`translationTimeoutSeconds`、`ttsProvider`（`google` 或 `local`）及 `localTtsVoice`。升级后，原默认端口 `11234` 转为 `12345`，其他有效的自定义端口继续生效。旧版 Google 或本地朗读选择和音色会保留，旧百度朗读或未设置时使用 Google。升级会迁移有效的翻译超时，清理旧翻译源、独立服务地址和百度凭据。
- `content.js` 负责划词弹窗、Opt+A 翻译、Opt+S 朗读和浮动整页翻译。三个开关初始关闭。划词开关通过 storage 事件同步各页，浮动按钮及快捷键开关通过消息更新当前活动页，其他页面刷新后读取。划词结果定位在按钮旁，快捷键结果定位在鼠标附近。两者保留词条换行，在结果返回后根据内容高度调整位置。
- 注入页面的 CSS 类使用 `pt-` 前缀。整页翻译逐段串行处理含连续两个英文字母的文本，跳过已处理节点与控件自身，只缓存成功译文。Stop 或 Dismiss 停止后续段落。等待当前请求结束后，使用 Clear 清空标记与缓存即可重译。关闭划词或快捷键弹窗后，迟到的结果只可能写入仍连接的原弹窗。

## 测试与调试

在项目根目录执行以下命令。单元测试只需要 Node。浏览器验收另需 Puppeteer 和可加载扩展的 Chromium，使用临时浏览器配置与随机端口的模拟服务。完整运行含 31 秒成功和 32 秒超时两次等待。

```sh
node --test tests/*.test.cjs
node tests/browser-mlx-serve.cjs
MLX_SERVE_LIVE=1 GOOGLE_TTS_LIVE=1 node tests/browser-mlx-serve.cjs
```

| 环境变量 | 作用 |
| --- | --- |
| `PUPPETEER_MODULE`、`CHROME_PATH` | 分别指定可加载的 Puppeteer 模块和 Chromium 可执行文件。 |
| `MLX_SERVE_LIVE=1` | 在模拟验收后，通过真实服务验证手动、划词、快捷键、整页翻译和 Kokoro 播放。 |
| `MLX_SERVE_PORT` | 真实网关端口，默认 `12345`。 |
| `GOOGLE_TTS_LIVE=1` | 追加 Google 英语朗读播放验收，需联网。 |
| `MLX_SERVE_SKIP_SLOW=1` | 调试时跳过两项长等待。完整超时和保活验收使用默认设置。 |

浏览器脚本用模拟服务验证面板、划词和 `Alt+A` 的单词详解，并检查整页中的 `bank` 标签只显示简短译文。启用 `MLX_SERVE_LIVE=1` 后，会在网页中选中 `bank` 调用真实模型，检查多义释义、英文例句和换行，并在输出的临时目录保存 `word-lookup.png`。脚本名称和 `MLX_SERVE_*` 环境变量沿用旧名，真实本地请求发往 mlx_gateway。

朗读验收通过面板按钮检查模拟 Kokoro 请求，通过 `SPEAK_TEXT` 消息检查真实服务的播放回执。验收网页 `⌥S` 时，按上面的步骤选中单词并实际听一次。浏览器脚本还检查设置持久化、超时、已关闭弹窗的结果隔离和错误不缓存。

调试后台可在 `chrome://extensions` 打开 Service worker DevTools。查看快捷键错误时打开目标网页的控制台，查看面板错误时右键检查弹窗。验收长请求时保持后台 worker 调试器断开。

# OMC 接你自己的 API（重要）

## 为什么不能直接填 OpenRouter

OMC 默认走 **OpenRouter**（`default_api_provider = "openrouter"`），
默认模型是 `google/gemini-3.1-flash-lite-preview`。
但它**支持任何 OpenAI 兼容 API**，只是配置项名字不叫 `OPENAI_BASE_URL`，
而是这三个：

| 环境变量 | 作用 | 例子 |
|---|---|---|
| `DEFAULT_API_PROVIDER` | 走哪家 | `custom`（关键！不走 custom 就不认自定义地址） |
| `DEFAULT_API_BASE_URL` | 你的地址 | `https://api.deepseek.com/v1` |
| `DEFAULT_LLM_MODEL` | 模型名 | `deepseek-chat` |

另外 Key 的变量名是 **`CUSTOM_API_KEY`**（因为 provider=custom）。

> 坑：`custom` 这个 provider 的 `base_url` 在注册表里是空字符串，
> 必须由 `DEFAULT_API_BASE_URL` 提供，两者缺一不可。

## 配置文件位置

`.onemancompany/.env`（在**启动时的当前目录**下，不是源码目录）

内容示例：

```env
DEFAULT_API_PROVIDER=custom
DEFAULT_API_BASE_URL=https://api.deepseek.com/v1
DEFAULT_LLM_MODEL=deepseek-chat
CUSTOM_API_KEY=sk-你的key
```

## 想接的服务商对照表

| 服务商 | DEFAULT_API_BASE_URL | 说明 |
|---|---|---|
| OpenAI | `https://api.openai.com/v1` | |
| DeepSeek | `https://api.deepseek.com/v1` | |
| 月之暗面 Kimi | `https://api.moonshot.cn/v1` | |
| 阿里百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | |
| 本地 Ollama | `http://127.0.0.1:11434/v1` | Key 随便填个非空值 |

## 也可以直接用内置 provider（不用 custom）

OMC 的注册表里已经内置了这些，直接填对应名字和 Key 即可：
`openrouter` / `openai` / `anthropic` / `kimi` / `deepseek` / `qwen` / `zhipu` / `groq` / `together` / `azure`

比如用 DeepSeek 官方通道：

```env
DEFAULT_API_PROVIDER=deepseek
DEFAULT_LLM_MODEL=deepseek-chat
DEEPSEEK_API_KEY=sk-你的key
```

> 内置 provider 的 base_url 由注册表给，不用自己填 —— 这也是为什么
> 上面建议「能用内置就用内置」，少一个出错点。

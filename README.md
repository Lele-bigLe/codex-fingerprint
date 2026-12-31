# Codex 模型指纹检测

在 Windows 终端里选择模型和思考强度，查看每条采样的进度、候选排名和多轮统计。中文界面基于 [Dubias / lmfpd](https://github.com/Ikaleio/dubias) 的检测引擎和参考库，属于第三方工具。

**检测结果只表示输出与参考库中各模型的相似程度。** 排名和参考置信度不能证明服务端实际使用的模型，也不能衡量模型能力。

## 快速开始

准备好 Windows 10 或 11、[Node.js](https://nodejs.org/) 22 及以上版本（含 npm）和 [Codex CLI](https://developers.openai.com/codex/cli/)。推荐使用 Windows Terminal 与 Node.js 24 LTS。脚本优先使用 PowerShell 7，也可调用系统自带的 Windows PowerShell。无需安装 NVM。

1. [下载源码 ZIP](https://github.com/Lele-bigLe/codex-fingerprint/archive/refs/heads/main.zip)，完整解压到可写目录，保留 `.runtime` 文件夹。
2. 双击 **Install.cmd**。它通过 npm 下载锁定版本的检测引擎、参考库和依赖，不会发起采样。
3. 在终端运行 `codex login status` 确认自己的 ChatGPT 登录状态。如果尚未登录，运行 `codex login`。请先阅读下方的账号说明。
4. 双击 **Start.cmd**。依次选择模型、思考强度、轮次和每轮采样条数。**最后一步按回车即开始发送请求。**

使用方向键移动或调整数值，也可以直接输入编号、名称或数字。部分终端会把滚轮转换为方向键。菜单中按 Esc 退出，检测时按 q 或 Ctrl+C 取消。

## 账号与数据

- 仅供本人在获授权的环境中使用。请先确认你的账号、组织政策和[适用服务条款](https://openai.com/policies/terms-of-use/)允许该类自动采样。不要共享账号或登录凭据。
- 交互菜单通过本机 Codex CLI 读取可选模型。检测适配器直接读取当前用户 `CODEX_HOME` 下的 `auth.json`，默认位于用户目录的 `.codex` 中。只支持文件形式的 ChatGPT 登录，不能读取仅保存在系统凭据库中的登录，也不支持 API Key 登录。详见 [Codex 身份验证](https://developers.openai.com/codex/auth/)。
- 正常采样使用登录令牌向 `https://chatgpt.com/backend-api/codex/responses` 发送生成的检测题目。该接口可能变化。评分在本地完成，无需把登录文件或回答上传到检测站。
- 默认只在终端显示结果。手动保存的报告可能含完整回答、请求设置及响应标识，请在分享前检查。不要在 Issue 中粘贴令牌、登录文件或未脱敏的日志。

## 采样与请求次数

默认 1 轮，每轮 3 条，客户端最多并发 3 条。每条失败最多额外重试 1 次，因此默认计划采样 3 条、最多发出 6 次请求，重试也可能消耗额度。多轮和多个模型按顺序执行。每轮少于 3 条有效样本时不提供参考置信度。

双击使用交互模式。在项目目录打开 PowerShell 也可直接指定参数。下面的命令会实际消耗额度，请按需选择其中一种运行。

```powershell
# 单条采样，仅查看候选排名
.\Start.cmd -Model (Read-Host '模型标识') -Effort high -Count 1

# 三轮采样，每轮三条，最多同时发两条，结果写入本地文件
.\Start.cmd -Model (Read-Host '模型标识') -Rounds 3 -Count 3 -Parallel 2 -Output .\result.json
```

按提示输入自己账号可用的模型标识，也可以把多个标识以英文逗号分隔。批量检测会逐个执行。使用 `-Json` 可直接输出 JSON。指定报告路径会覆盖同名文件。

## 更新

- **Git 克隆版**　关闭检测窗口，双击 **Update.cmd**。脚本先执行 `git pull --ff-only`，成功后按锁文件重装本项目依赖。若拉取失败，先检查本地修改或网络。
- **ZIP 下载版**　重新下载并解压到新目录，运行 **Install.cmd**。旧目录和报告可以继续保留。

希望以后双击更新，可在首次下载时选择 Git 克隆。

```powershell
git clone https://github.com/Lele-bigLe/codex-fingerprint.git
cd codex-fingerprint
.\Install.cmd
```

项目通过 GitHub Dependabot 跟踪 npm 上的 `lmfpd`，有新版时提交更新建议。维护者核对中文界面、数据和评分兼容性并合并后，用户再更新。启动检测不会自动安装新代码，参考库版本可能晚于网页版。

## 常见问题

- **找不到模型目录**　确认终端能找到 `codex.exe` 或 `codex.cmd`，且当前 Codex CLI 支持 `codex debug models`。
- **登录文件不可用**　先确认登录方式和 `CODEX_HOME`。如果组织要求使用系统凭据库，请遵循组织要求。
- **连接失败**　检查网络和代理。Node.js 22.21+ 的 22.x、24.5 及以上版本会启用环境代理支持，读取 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY`。本工具不会更改系统代理。
- **只显示英文界面**　中文界面会加载引擎内部模块。若找不到需要的导出，适配器会回退到引擎原生界面。请用当前项目的锁文件重新安装，避免单独替换检测数据。

## 友情社区

欢迎来 [LINUX DO（L 站）](https://linux.do/) 交流 Codex 使用心得和模型指纹检测经验。

## 第三方声明

检测逻辑和参考数据来自 [Dubias](https://github.com/Ikaleio/dubias)。本仓库保留 [lmfpd 的 MIT 许可和版权声明](LICENSE-lmfpd.txt)。依赖在用户本机安装，分别遵循各自的许可。本项目与 OpenAI 及 Dubias 官方无隶属关系。
